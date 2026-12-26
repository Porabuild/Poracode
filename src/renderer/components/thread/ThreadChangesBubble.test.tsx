import { fireEvent, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { threadSchema, type GitStatusResult } from "@/shared/contracts";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { ThreadChangesBubble } from "./ThreadChangesBubble";

const compactLayoutMock = vi.hoisted(() => ({ value: false }));

vi.mock("@/renderer/adaptiveLayout", () => ({
  useCompactLayout: () => compactLayoutMock.value,
  isCompactLayoutViewport: () => compactLayoutMock.value,
}));

vi.mock("@heroui/react", () => {
  const Tooltip = Object.assign((props: { children: ReactNode }) => <>{props.children}</>, {
    Trigger: (props: { children: ReactNode }) => <>{props.children}</>,
    Content: (props: { children: ReactNode }) => <div role="tooltip">{props.children}</div>,
  });
  return { Tooltip };
});

function makeStatus(overrides: Partial<GitStatusResult> = {}): GitStatusResult {
  return {
    isRepo: true,
    branch: "poracode/fix-pwa-worktree-setup",
    tracking: "origin/poracode/fix-pwa-worktree-setup",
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

describe("ThreadChangesBubble", () => {
  beforeEach(() => {
    compactLayoutMock.value = false;
    useAppStore.setState({ threads: [] });
    useGitStore.setState({
      statuses: {},
      worktreeStatuses: {},
      prData: {},
      prDetails: {},
    });
    usePanelStore.setState({
      gitReviewContext: null,
      gitReviewAsPanel: false,
      gitOverlayOpen: false,
      rightPanelTab: "git",
      mobileUtilityPage: null,
    });
  });

  it("keeps a clean worktree visible as an icon-only glass control with its name in a tooltip", () => {
    const worktreePath = "/repo/.poracode/worktrees/poracode-fix-pwa-worktree-setup";
    useGitStore.setState({
      worktreeStatuses: {
        [worktreePath]: makeStatus(),
      },
    });

    render(
      <ThreadChangesBubble
        projectId="project-1"
        worktreePath={worktreePath}
        worktreeName="poracode/fix-pwa-worktree-setup"
      />,
    );

    const bubble = screen.getByRole("button", { name: /^Review changes/ });

    expect(bubble).toHaveClass(
      "poracode-floating-chrome",
      "poracode-floating-chrome--bubble",
      "w-7",
    );
    // Positioning belongs to the composer's shared bubble wrapper, not the bubble.
    expect(bubble).not.toHaveClass("absolute");
    expect(bubble.querySelector(".lucide-git-fork")).not.toBeNull();
    expect(screen.getByRole("tooltip")).toHaveTextContent("poracode/fix-pwa-worktree-setup");
  });

  it("shows worktree changes beside the icon and opens Git review for that worktree", () => {
    const worktreePath = "C:\\repo-worktrees\\calm-viper";
    useGitStore.setState({
      worktreeStatuses: {
        [worktreePath]: makeStatus({ totalInsertions: 42, totalDeletions: 7 }),
      },
    });

    render(<ThreadChangesBubble projectId="project-1" worktreePath={worktreePath} />);

    const bubble = screen.getByRole("button", { name: /^Review changes/ });

    expect(bubble).toHaveTextContent("+42");
    expect(bubble).toHaveTextContent("-7");
    expect(screen.getByRole("tooltip")).toHaveTextContent("calm-viper");

    fireEvent.click(bubble);

    expect(usePanelStore.getState().gitReviewContext).toEqual({
      projectId: "project-1",
      worktreePath,
    });
    expect(usePanelStore.getState().gitReviewAsPanel).toBe(true);
    expect(bubble).toHaveAttribute("aria-pressed", "true");
    expect(bubble).toHaveAccessibleName("Close changes, +42 -7");
    expect(bubble).toHaveClass("poracode-floating-chrome--bubble");
    expect(bubble).not.toHaveClass(
      "poracode-floating-chrome--active",
      "poracode-floating-chrome--bubble-active",
    );
  });

  it("opens the dedicated Git page from the compact changes chip", () => {
    compactLayoutMock.value = true;
    const worktreePath = "/repo/.poracode/worktrees/mobile-git";
    useGitStore.setState({
      worktreeStatuses: {
        [worktreePath]: makeStatus({ totalInsertions: 4, totalDeletions: 2 }),
      },
    });

    render(<ThreadChangesBubble compact projectId="project-1" worktreePath={worktreePath} />);
    const bubble = screen.getByRole("button", { name: /^Review changes/ });
    expect(bubble.querySelector(".lucide-git-fork")).not.toBeNull();
    expect(bubble.querySelector(".lucide-git-branch")).toBeNull();
    fireEvent.click(bubble);

    expect(usePanelStore.getState()).toMatchObject({
      gitReviewContext: { projectId: "project-1", worktreePath },
      gitReviewAsPanel: true,
      gitOverlayOpen: false,
      mobileUtilityPage: "workspace",
      rightPanelTab: "git",
    });
  });

  it("uses the branch icon for compact root-project changes", () => {
    compactLayoutMock.value = true;
    useGitStore.setState({
      statuses: {
        "project-1": makeStatus({ totalInsertions: 4 }),
      },
    });

    render(<ThreadChangesBubble compact projectId="project-1" />);

    const bubble = screen.getByRole("button", { name: /^Review changes/ });
    expect(bubble.querySelector(".lucide-git-branch")).not.toBeNull();
    expect(bubble.querySelector(".lucide-git-fork")).toBeNull();
  });

  it("shows the PR number beside its status-colored icon in the Git bubble", () => {
    const worktreePath = "C:\\repo-worktrees\\calm-viper";
    useGitStore.setState({
      worktreeStatuses: {
        [worktreePath]: makeStatus(),
      },
      prData: {
        [worktreePath]: {
          number: 427,
          state: "open",
          title: "Fix thread tool menu",
          url: "https://github.com/poracode/poracode/pull/427",
          baseBranch: "master",
          isDraft: false,
          checksStatus: "PENDING",
          updatedAt: "2026-07-30T00:00:00.000Z",
        },
      },
    });

    render(<ThreadChangesBubble projectId="project-1" worktreePath={worktreePath} />);

    const bubble = screen.getByRole("button", { name: /^Review changes/ });
    const prIcon = bubble.querySelector(".lucide-git-pull-request");

    expect(bubble).toHaveClass("px-3");
    expect(bubble).toHaveTextContent("#427");
    expect(prIcon).toHaveClass("text-warning");
    expect(bubble.querySelector(".lucide-git-fork")).toBeNull();
  });

  it("shows a warning icon when a review is required despite successful checks", () => {
    const worktreePath = "C:\\repo-worktrees\\calm-viper";
    useGitStore.setState({
      worktreeStatuses: {
        [worktreePath]: makeStatus(),
      },
      prData: {
        [worktreePath]: {
          number: 427,
          state: "open",
          title: "Fix thread tool menu",
          url: "https://github.com/poracode/poracode/pull/427",
          baseBranch: "master",
          isDraft: false,
          checksStatus: "SUCCESS",
          reviewDecision: "REVIEW_REQUIRED",
          updatedAt: "2026-07-30T00:00:00.000Z",
        },
      },
    });

    render(<ThreadChangesBubble projectId="project-1" worktreePath={worktreePath} />);

    expect(
      screen
        .getByRole("button", { name: /^Review changes/ })
        .querySelector(".lucide-git-pull-request"),
    ).toHaveClass("text-warning");
  });

  it.each([
    ["PENDING", "text-warning", "Checks pending"],
    ["FAILURE", "text-danger", "Checks failed"],
  ])("shows %s linked checks before the branch lookup finishes", (checksStatus, tone, label) => {
    const now = "2026-07-30T00:00:00.000Z";
    const thread = threadSchema.parse({
      id: "thread-1",
      projectId: "project-1",
      title: "Test",
      agentKind: "codex",
      config: { model: "test" },
      status: "idle",
      attention: "none",
      createdAt: now,
      updatedAt: now,
      pullRequests: [
        {
          projectId: "project-1",
          repository: "owner/repo",
          url: "https://github.com/owner/repo/pull/427",
          number: 427,
          state: "open",
          source: "created",
          checksStatus,
          linkedAt: now,
          updatedAt: now,
        },
      ],
    });
    useAppStore.setState({ threads: [thread] });
    render(
      <ThreadChangesBubble threadId={thread.id} projectId={thread.projectId} worktreePath="/wt" />,
    );
    const bubble = screen.getByRole("button", { name: `Review changes, #427 ${label}` });
    expect(bubble.querySelector(".lucide-git-pull-request")).toHaveClass(tone);
  });

  it("stays hidden for a clean root project", () => {
    useGitStore.setState({
      statuses: {
        "project-1": makeStatus(),
      },
    });

    render(<ThreadChangesBubble projectId="project-1" />);

    expect(screen.queryByRole("button", { name: /^Review changes/ })).not.toBeInTheDocument();
  });
});
