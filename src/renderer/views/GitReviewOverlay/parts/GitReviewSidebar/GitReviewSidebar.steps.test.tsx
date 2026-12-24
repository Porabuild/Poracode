import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GitStatusResult, PrData, PrStackInfo, Project } from "@/shared/contracts";
import { renderWithI18n } from "@/renderer/testUtils/i18n";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitReviewActionStore } from "@/renderer/state/gitReviewActionStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { GitReviewSidebar } from "./GitReviewSidebar";

const bridge = vi.hoisted(() => ({
  ghPollPullRequests:
    vi.fn<() => Promise<{ status: string; prs: Record<string, unknown>; pullRequests: [] }>>(),
  gitListBranches: vi.fn<() => Promise<unknown>>(),
  gitGetWorktreeSourceBranch:
    vi.fn<
      () => Promise<{ sourceBranch: string | null; commitsAhead: number; sourceAhead: number }>
    >(),
  gitPush: vi.fn<() => Promise<void>>(),
  gitPullRebase: vi.fn<() => Promise<void>>(),
  gitFetch: vi.fn<() => Promise<void>>(),
  getGitStatus: vi.fn<() => Promise<{ tracking: string; behind: number }>>(),
  forgeGetPrStack: vi.fn<() => Promise<{ stack: PrStackInfo | null }>>(),
  forgeRestackPr:
    vi.fn<(input: unknown) => Promise<{ stack: PrStackInfo; updatedCount: number }>>(),
}));
vi.mock("@/renderer/bridge", () => ({ readBridge: () => bridge, isWindows: () => false }));
vi.mock("@/renderer/state/gitRefresh", () => ({
  startPostPushPrStatusRefresh: vi.fn<() => void>(),
  refreshSinglePr: vi.fn<() => Promise<void>>(async () => undefined),
}));
vi.mock("@/renderer/views/MainView/parts/AppShell/AppShell", () => ({
  useSidebar: () => ({ isCollapsed: false, collapse: () => {}, expand: () => {} }),
}));

const worktreePath = "/repo-wt";
const branch = "feature";
const project: Project = {
  id: "project-1",
  name: "Repo",
  createdAt: "2026-12-01T00:00:00.000Z",
  location: { kind: "posix", path: "/repo" },
};
const cleanStatus: GitStatusResult = {
  isRepo: true,
  branch,
  tracking: `origin/${branch}`,
  hasRemote: true,
  remoteInfo: null,
  headSha: "sha-1",
  ahead: 0,
  behind: 0,
  staged: [],
  unstaged: [],
  totalInsertions: 0,
  totalDeletions: 0,
};

function Panel(props: { gitStatus: GitStatusResult }) {
  return (
    <GitReviewSidebar
      project={project}
      gitStatus={props.gitStatus}
      selectedFile={null}
      selectedStaged={false}
      worktreeBranch={branch}
      worktreePath={worktreePath}
      statusKey={worktreePath}
      refreshKey={1}
      mode="panel"
      onSelectFile={() => undefined}
      onClose={() => undefined}
      onRefresh={() => undefined}
    />
  );
}

/** Reports how far the branch is ahead of `main`. */
function mockCommitsAhead(commitsAhead: number) {
  bridge.gitGetWorktreeSourceBranch.mockResolvedValue({
    sourceBranch: "main",
    commitsAhead,
    sourceAhead: 0,
  });
}

describe("GitReviewSidebar next step", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bridge.ghPollPullRequests.mockResolvedValue({ status: "ready", prs: {}, pullRequests: [] });
    bridge.gitListBranches.mockResolvedValue({
      current: branch,
      branches: [{ name: "main", current: false, commit: "base", isRemote: false }],
    });
    bridge.gitPush.mockResolvedValue(undefined);
    bridge.gitPullRebase.mockResolvedValue(undefined);
    bridge.forgeGetPrStack.mockImplementation(() => new Promise(() => {}));
    mockCommitsAhead(1);
    useAppStore.setState({ threads: [] });
    useSharedSettings.setState({ prCreateMode: "dialog" });
    useGitStore.setState({
      ghAvailable: { [project.id]: true },
      prData: {},
      prDetails: {},
      prStacks: {},
      worktreeSourceInfo: {},
    });
    useGitReviewActionStore.setState({ panels: {} });
  });

  it("offers Create PR next to the commit actions when the branch is already pushed", async () => {
    const dirty: GitStatusResult = {
      ...cleanStatus,
      unstaged: [{ path: "a.ts", status: "M", staged: false, insertions: 1, deletions: 0 }],
    };
    renderWithI18n(<Panel gitStatus={dirty} />);
    await waitFor(() =>
      expect(useGitStore.getState().worktreeSourceInfo[worktreePath]?.commitsAhead).toBe(1),
    );
    fireEvent.click(await screen.findByRole("button", { name: "More commit options" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Create PR" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("does not commit while a file still has conflicts", async () => {
    const change = { status: "M", staged: false, insertions: 1, deletions: 0 } as const;
    const conflicted: GitStatusResult = {
      ...cleanStatus,
      mergeInProgress: true,
      conflictFiles: [{ ...change, path: "b.ts", status: "U" }],
      unstaged: [{ ...change, path: "a.ts" }],
    };
    const view = renderWithI18n(<Panel gitStatus={conflicted} />);
    expect(await screen.findByRole("button", { name: "Commit & Push" })).toBeDisabled();

    view.rerender(<Panel gitStatus={{ ...conflicted, conflictFiles: [] }} />);
    expect(screen.getByRole("button", { name: "Commit & Push" })).toBeEnabled();
  });

  it("recounts commits when the branch moves outside the panel", async () => {
    mockCommitsAhead(0);
    const view = renderWithI18n(<Panel gitStatus={cleanStatus} />);
    await waitFor(() => expect(bridge.gitGetWorktreeSourceBranch).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: /Create PR/ })).not.toBeInTheDocument();

    mockCommitsAhead(1);
    view.rerender(<Panel gitStatus={{ ...cleanStatus, headSha: "sha-2", ahead: 1 }} />);
    expect(await screen.findByRole("button", { name: "Push & Create PR" })).toBeEnabled();
  });

  it("opens the pull request dialog only after the push succeeded", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    renderWithI18n(<Panel gitStatus={{ ...cleanStatus, ahead: 1 }} />);
    const step = await screen.findByRole("button", { name: "Push & Create PR" });

    bridge.gitPush.mockRejectedValueOnce(new Error("rejected"));
    await act(async () => fireEvent.click(step));
    expect(bridge.gitPush).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: "Push & Create PR" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("confirms a restack that rewrites more than one branch", async () => {
    const layer = (number: number, baseBranch: string, state: "open" | "merged" = "open") => ({
      number,
      headBranch: `layer-${number}`,
      baseBranch,
      headSha: `sha-${number}`,
      state,
    });
    const stack: PrStackInfo = {
      kind: "derived",
      base: "main",
      layers: [layer(1, "main", "merged"), layer(2, "layer-1"), layer(3, "layer-2")],
    };
    const pr: PrData = {
      number: 2,
      state: "open",
      title: "Layer 2",
      url: "https://github.com/example/repo/pull/2",
      baseBranch: "layer-1",
      isDraft: false,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      updatedAt: "2026-12-01T00:00:00.000Z",
      source: {
        forge: "github",
        host: "https://github.com",
        repository: "example/repo",
        remote: "origin",
        capabilities: {
          mergeMethods: ["squash"],
          reviewDecisions: ["approve"],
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
          stacks: true,
          stackActions: true,
        },
      },
    };
    bridge.ghPollPullRequests.mockImplementation(() => new Promise(() => {}));
    let finishRestack!: (result: { stack: PrStackInfo; updatedCount: number }) => void;
    bridge.forgeRestackPr.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishRestack = resolve;
        }),
    );
    bridge.gitFetch.mockResolvedValue(undefined);
    bridge.getGitStatus.mockResolvedValue({ tracking: "origin/layer-2", behind: 1 });
    useGitStore.setState({
      prData: { [worktreePath]: pr },
      prStacks: { [`${project.id}#2`]: stack },
    });
    renderWithI18n(<Panel gitStatus={cleanStatus} />);

    fireEvent.click(await screen.findByRole("button", { name: "Restack 2 PRs" }));
    expect(await screen.findByText("Restack 2 pull requests?")).toBeInTheDocument();
    expect(bridge.forgeRestackPr).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Restack" })));
    expect(bridge.forgeRestackPr).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        prNumber: 2,
        expectedLayers: [
          { number: 2, headBranch: "layer-2", headSha: "sha-2" },
          { number: 3, headBranch: "layer-3", headSha: "sha-3" },
        ],
      }),
    );
    // Syncing now would merge the commits the restack is replacing.
    expect(screen.getByRole("button", { name: "Sync" })).toBeDisabled();
    await act(async () => finishRestack({ stack, updatedCount: 2 }));
    expect(bridge.gitPullRebase).toHaveBeenCalledExactlyOnceWith({
      projectLocation: { kind: "posix", path: worktreePath },
      remote: "origin",
    });
    expect(screen.getByRole("button", { name: "Sync" })).toBeEnabled();
  });
});
