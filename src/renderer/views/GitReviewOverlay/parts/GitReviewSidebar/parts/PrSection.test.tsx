import { createContext, use, type ReactNode } from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrData, PrDetails, PrWatch } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useGitStore } from "@/renderer/state/gitStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { PrActions } from "./PrActions";
import { PrSection } from "./PrSection";

const prWatchControls = vi.hoisted(() => vi.fn<(props: unknown) => void>());

function hasWarningText(node: HTMLElement): boolean {
  return (
    node.classList.contains("text-warning") ||
    node.parentElement?.classList.contains("text-warning") === true ||
    node.parentElement?.parentElement?.classList.contains("text-warning") === true
  );
}

vi.mock("./PrWatchControls", () => ({
  PrWatchControls: (props: unknown) => {
    prWatchControls(props);
    return <div data-testid="pr-watch-controls" />;
  },
}));

vi.mock("@heroui/react", () => {
  const MenuAction = createContext<((key: string) => void) | undefined>(undefined);
  function Wrapper(props: { children?: ReactNode }) {
    return <>{props.children}</>;
  }

  function Button(props: {
    children?: ReactNode | ((state: { isPending: boolean }) => ReactNode);
    isDisabled?: boolean;
    isPending?: boolean;
    "aria-label"?: string;
    "aria-busy"?: boolean;
    onPress?: () => void;
  }) {
    return (
      <button
        type="button"
        aria-label={props["aria-label"]}
        aria-busy={props["aria-busy"]}
        disabled={props.isDisabled}
        onClick={props.onPress}
      >
        {typeof props.children === "function"
          ? props.children({ isPending: props.isPending ?? false })
          : props.children}
      </button>
    );
  }

  const ButtonGroup = Object.assign(Wrapper, { Separator: () => null });
  const Dropdown = Object.assign(Wrapper, {
    Popover: Wrapper,
    Menu: (props: { children?: ReactNode; onAction?: (key: string) => void }) => (
      <MenuAction.Provider value={props.onAction}>{props.children}</MenuAction.Provider>
    ),
    Item: (props: { children?: ReactNode; id: string; isDisabled?: boolean }) => {
      const onAction = use(MenuAction);
      return (
        <button
          type="button"
          role="menuitem"
          disabled={props.isDisabled}
          onClick={() => onAction?.(props.id)}
        >
          {props.children}
        </button>
      );
    },
  });
  const Tooltip = Object.assign(Wrapper, {
    Trigger: Wrapper,
    Content: Wrapper,
  });
  const Popover = Object.assign(Wrapper, {
    Trigger: (props: { children?: ReactNode; "aria-label"?: string; className?: string }) => (
      <div
        role={props["aria-label"] ? "button" : undefined}
        aria-label={props["aria-label"]}
        className={props.className}
      >
        {props.children}
      </div>
    ),
    Content: (props: { children?: ReactNode }) => (
      <div data-testid="popover-content">{props.children}</div>
    ),
    Dialog: Wrapper,
    Heading: Wrapper,
    Arrow: () => null,
  });

  return {
    Button,
    ButtonGroup,
    Dropdown,
    Label: Wrapper,
    Link: Wrapper,
    Popover,
    Separator: () => null,
    ToggleButton: Button,
    Tooltip,
  };
});

const prKey = "C:\\repo-worktree";
const projectId = "project-1";
const pr: PrData = {
  number: 42,
  state: "open",
  title: "Improve PR summary",
  url: "https://github.com/example/poracode/pull/42",
  baseBranch: "main",
  isDraft: false,
  checksStatus: "PENDING",
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  updatedAt: "2026-07-13T12:00:00Z",
};

const details: PrDetails = {
  number: 42,
  title: pr.title,
  body: "",
  baseBranch: "main",
  headBranch: "feature/pr-summary",
  additions: 51,
  deletions: 7,
  changedFiles: 4,
  mergedAt: null,
  mergedBy: null,
  closedAt: null,
  commits: [],
  comments: [],
  reviews: [],
  checks: [
    {
      name: "Lint",
      state: "COMPLETED",
      conclusion: "SUCCESS",
      startedAt: "2026-07-13T12:00:00Z",
      completedAt: "2026-07-13T12:00:46Z",
    },
    { name: "Typecheck", state: "SUCCESS", conclusion: "" },
    { name: "Test", state: "IN_PROGRESS", conclusion: "" },
  ],
};

const baseProps = {
  prKey,
  projectId,
  prLoading: false,
  handleMergePr: vi.fn<(method: "merge" | "squash" | "rebase", admin?: boolean) => Promise<void>>(
    async () => undefined,
  ),
  handleClosePr: vi.fn<() => Promise<void>>(async () => undefined),
  handleMarkPrReady: vi.fn<() => Promise<void>>(async () => undefined),
  handleEnqueuePr: vi.fn<() => Promise<void>>(async () => undefined),
  handleDequeuePr: vi.fn<() => Promise<void>>(async () => undefined),
  handleUpdatePrBranch: vi.fn<(rebase?: boolean) => Promise<void>>(async () => undefined),
  handleRestack: vi.fn<() => void>(),
  handleMergeStack: vi.fn<() => Promise<void>>(async () => undefined),
};

function getInlineByText(text: string): HTMLElement[] {
  return screen
    .getAllByText(text)
    .filter((el) => el.closest('[data-testid="popover-content"]') === null);
}

/** The panel's arrangement: status on top, next step in the footer. */
function PrPanel(props: Partial<Parameters<typeof PrSection>[0]>) {
  return (
    <>
      <PrSection {...baseProps} {...props} footerOwnsNextStep />
      <PrActions {...baseProps} {...props} />
    </>
  );
}

describe("PrSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prWatchControls.mockClear();
    useGitStore.setState({ prData: { [prKey]: pr }, prDetails: {} });
    useSharedSettings.setState({ prMergeMethod: "squash" });
  });

  it("shows target branch, diff totals, and passed checks", () => {
    useGitStore.getState().setPrDetails(`${projectId}#${pr.number}`, details);
    const onRefreshPr = vi.fn<() => Promise<void>>(async () => undefined);
    const onInitialWatchUsed = vi.fn<() => void>();
    const initialWatch = {
      projectId,
      prNumber: pr.number,
      headBranch: details.headBranch,
      watchEnabled: true,
      autoMerge: true,
      agentKind: "codex",
      config: { model: "gpt-5.7" },
      lastCommentCursor: null,
      lastReviewCommentCursor: null,
      lastReviewCursor: null,
      lastCheckKey: null,
      activeThreadId: null,
      lastError: null,
      blockedReason: null,
    } satisfies PrWatch;

    render(
      <PrSection
        {...baseProps}
        onRefreshPr={onRefreshPr}
        initialWatch={initialWatch}
        onInitialWatchUsed={onInitialWatchUsed}
      />,
    );

    const branch = screen.getByLabelText("Target branch: main");
    expect(branch).toHaveTextContent("main");
    expect(branch).not.toHaveTextContent("Target branch");
    expect(screen.getByText("+51")).toBeInTheDocument();
    expect(screen.getByText("−7")).toBeInTheDocument();
    const checksTrigger = screen.getByRole("button", { name: "Checks: 2 of 3 passed" });
    expect(checksTrigger.querySelector("svg")).not.toBeNull();
    expect(checksTrigger).not.toHaveTextContent("2/3");
    expect(screen.getByText("2/3")).toBeInTheDocument();
    expect(screen.getByText("Lint").parentElement).toHaveTextContent("46s · Passed");
    expect(screen.getByText("Test").parentElement).toHaveTextContent("Running");
    expect(onRefreshPr).not.toHaveBeenCalled();
    expect(screen.getByTestId("pr-watch-controls")).toBeInTheDocument();
    expect(prWatchControls).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId,
        prNumber: 42,
        headBranch: "feature/pr-summary",
        initialWatch,
        onInitialWatchUsed,
      }),
    );
  });

  it("requests details once when the compact PR data has no details", async () => {
    const onRefreshPr = vi.fn<() => Promise<void>>(async () => undefined);
    const view = render(<PrSection {...baseProps} onRefreshPr={onRefreshPr} />);

    await waitFor(() => expect(onRefreshPr).toHaveBeenCalledOnce());
    expect(screen.queryByText("+51")).not.toBeInTheDocument();

    view.rerender(<PrSection {...baseProps} onRefreshPr={onRefreshPr} />);
    expect(onRefreshPr).toHaveBeenCalledOnce();
  });

  it("renders only the status dot on the PR title row without duplicating the blocked label", () => {
    useGitStore.setState({
      prData: {
        [prKey]: {
          ...pr,
          checksStatus: "FAILURE",
          mergeStateStatus: "BLOCKED",
        },
      },
    });

    render(<PrPanel onBypassChange={() => undefined} />);

    const titleRow = screen.getByText("#42 - Improve PR summary").parentElement!;
    const trigger = screen.getByRole("button", { name: "Merging is blocked" });
    expect(titleRow).toContainElement(trigger);
    expect(trigger).toHaveTextContent("");
    expect(trigger.querySelector(".rounded-full")).toHaveClass("bg-danger");

    // Outside popovers, "Merging is blocked" appears only once (in the bottom blocked block).
    expect(getInlineByText("Merging is blocked")).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "Bypass branch protection rules" }),
    ).toBeInTheDocument();
  });

  it("falls back to Draft in the PR link when a draft PR has an empty title", () => {
    useGitStore.setState({
      prData: {
        [prKey]: {
          ...pr,
          state: "draft",
          isDraft: true,
          title: "",
        },
      },
    });

    render(<PrPanel />);

    expect(screen.getByText("#42 - Draft")).toBeInTheDocument();
  });

  it("shows a danger status when merge conflicts must be resolved", () => {
    useGitStore.setState({
      prData: {
        [prKey]: {
          ...pr,
          checksStatus: "SUCCESS",
          mergeable: "CONFLICTING",
          mergeStateStatus: "DIRTY",
        },
      },
    });

    render(<PrPanel />);

    const indicator = screen
      .getByText("#42 - Improve PR summary")
      .parentElement?.querySelector(".rounded-full");
    expect(indicator).toHaveClass("bg-danger");
    expect(indicator).not.toHaveClass("bg-success");
  });

  it("shows pending checks instead of a danger status when GitHub blocks a running check", () => {
    useGitStore.setState({
      prData: {
        [prKey]: {
          ...pr,
          checksStatus: "PENDING",
          mergeStateStatus: "BLOCKED",
        },
      },
    });
    useGitStore.getState().setPrDetails(`${projectId}#${pr.number}`, details);

    render(<PrPanel />);

    const indicator = screen
      .getByText("#42 - Improve PR summary")
      .parentElement?.querySelector(".rounded-full");
    expect(indicator).toHaveClass("bg-warning");
    expect(indicator).not.toHaveClass("bg-danger");
    expect(screen.getAllByText("Checks pending").every(hasWarningText)).toBe(true);
    expect(screen.queryByText("Merging is blocked")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Merge PR: Squash" })).toBeDisabled();
  });

  it("shows a danger status for requested changes when merge-state data is missing", () => {
    useGitStore.setState({
      prData: {
        [prKey]: {
          number: pr.number,
          state: pr.state,
          title: pr.title,
          url: pr.url,
          baseBranch: pr.baseBranch,
          isDraft: pr.isDraft,
          checksStatus: "SUCCESS",
          reviewDecision: "CHANGES_REQUESTED",
          updatedAt: pr.updatedAt,
        },
      },
    });

    render(<PrPanel />);

    const indicator = screen
      .getByText("#42 - Improve PR summary")
      .parentElement?.querySelector(".rounded-full");
    expect(indicator).toHaveClass("bg-danger");
    expect(indicator).not.toHaveClass("bg-success");
  });

  it("blocks merging when approval is required and merge-state data is missing", () => {
    useGitStore.setState({
      prData: {
        [prKey]: {
          number: pr.number,
          state: pr.state,
          title: pr.title,
          url: pr.url,
          baseBranch: pr.baseBranch,
          isDraft: pr.isDraft,
          checksStatus: "SUCCESS",
          reviewDecision: "REVIEW_REQUIRED",
          updatedAt: pr.updatedAt,
        },
      },
    });

    render(<PrPanel />);

    expect(screen.getAllByText("Awaiting review").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Merge PR: Squash" })).toBeDisabled();
  });

  it("shows awaiting review instead of a danger status when only approval is missing", () => {
    useGitStore.setState({
      prData: {
        [prKey]: {
          ...pr,
          checksStatus: "SUCCESS",
          reviewDecision: "REVIEW_REQUIRED",
          mergeable: "MERGEABLE",
          mergeStateStatus: "BLOCKED",
        },
      },
    });

    render(<PrPanel />);

    const indicator = screen
      .getByText("#42 - Improve PR summary")
      .parentElement?.querySelector(".rounded-full");
    expect(indicator).toHaveClass("bg-warning");
    expect(indicator).not.toHaveClass("bg-danger");
    expect(screen.getAllByText("Awaiting review").every(hasWarningText)).toBe(true);
    expect(screen.queryByText("Merging is blocked")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Merge PR: Squash" })).toBeDisabled();
  });

  it("keeps the branch-update reason when approval and a behind branch are both present", () => {
    useGitStore.setState({
      prData: {
        [prKey]: {
          ...pr,
          checksStatus: "SUCCESS",
          reviewDecision: "REVIEW_REQUIRED",
          mergeStateStatus: "BEHIND",
        },
      },
    });

    render(<PrPanel />);

    expect(screen.getAllByText("Merging is blocked").length).toBeGreaterThan(0);
    expect(getInlineByText("Base branch is ahead — branch must be updated first.")).toHaveLength(1);
    expect(screen.queryByText("Awaiting review")).not.toBeInTheDocument();
  });

  it("keeps checks pending when a review is also required while CI is running", () => {
    useGitStore.setState({
      prData: {
        [prKey]: {
          ...pr,
          checksStatus: "PENDING",
          reviewDecision: "REVIEW_REQUIRED",
          mergeStateStatus: "BLOCKED",
        },
      },
    });

    render(<PrPanel />);

    expect(screen.getAllByText("Checks pending").every(hasWarningText)).toBe(true);
    expect(screen.queryByText("Awaiting review")).not.toBeInTheDocument();
    expect(screen.queryByText("Merging is blocked")).not.toBeInTheDocument();
  });

  it("uses the selected merge method for the primary merge action", () => {
    useSharedSettings.setState({ prMergeMethod: "merge" });
    render(<PrPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Merge PR: Commit" }));

    expect(baseProps.handleMergePr).toHaveBeenCalledWith("merge", false);
  });

  it("moves the next step into the row menu while the footer is busy with another step", () => {
    render(<PrSection {...baseProps} />);
    expect(screen.getByText("Merge PR: Squash")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Merge PR: Squash" })).not.toBeInTheDocument();
  });

  it("offers the branch update first when the base moved ahead", () => {
    useGitStore.setState({
      prData: { [prKey]: { ...pr, checksStatus: "SUCCESS", mergeStateStatus: "BEHIND" } },
    });
    render(<PrPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Update branch" }));
    expect(baseProps.handleUpdatePrBranch).toHaveBeenCalledWith(false);
  });
});

describe("stacked pull requests", () => {
  const source = {
    forge: "github",
    host: "https://github.com",
    repository: "example/poracode",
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
      mergeQueue: true,
      stacks: true,
      stackActions: true,
    },
  } satisfies NonNullable<PrData["source"]>;
  const layer = (number: number, base: string, state: PrData["state"] = "open") => ({
    number,
    headBranch: `layer-${number}`,
    baseBranch: base,
    headSha: `sha-${number}`,
    title: `Layer ${number}`,
    state,
  });
  const showStack = (layers: ReturnType<typeof layer>[], prOverrides: Partial<PrData> = {}) =>
    useGitStore.setState({
      prData: { [prKey]: { ...pr, checksStatus: "SUCCESS", source, ...prOverrides } },
      prDetails: {},
      prStacks: { [`${projectId}#42`]: { kind: "derived", base: "main", layers } },
    });

  beforeEach(() => {
    vi.clearAllMocks();
    useSharedSettings.setState({ prMergeMethod: "squash" });
  });

  it("merges through the current layer and leaves the layers above it alone", () => {
    showStack([layer(41, "main"), layer(42, "layer-41"), layer(43, "layer-42")]);
    render(<PrPanel />);

    fireEvent.click(screen.getByRole("button", { name: "Merge 2 PRs" }));

    expect(baseProps.handleMergeStack).toHaveBeenCalledWith(
      [
        { number: 41, headBranch: "layer-41", headSha: "sha-41" },
        { number: 42, headBranch: "layer-42", headSha: "sha-42" },
      ],
      "squash",
      undefined,
    );
  });

  it("lists the layers newest first above the base branch", () => {
    showStack([layer(41, "main"), layer(42, "layer-41"), layer(43, "layer-42")]);
    render(<PrPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Stack 2/3" }));
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "#43Layer 43",
      "#42Layer 42",
      "#41Layer 41",
      "main",
    ]);
  });

  it("asks for a restack once the layer below has merged", () => {
    showStack([layer(41, "main", "merged"), layer(42, "layer-41"), layer(43, "layer-42")]);
    render(<PrPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Restack 2 PRs" }));
    expect(baseProps.handleRestack).toHaveBeenCalledWith([
      { number: 42, headBranch: "layer-42", headSha: "sha-42" },
      { number: 43, headBranch: "layer-43", headSha: "sha-43" },
    ]);
  });

  it("explains a stack blocked by a lower draft", () => {
    showStack([layer(41, "main", "draft"), layer(42, "layer-41")]);
    render(<PrPanel />);
    expect(screen.getByRole("button", { name: "Merge 2 PRs" })).toBeDisabled();
    expect(getInlineByText("Lower layers include a draft PR.")).toHaveLength(1);
  });

  it("shows no footer step while queued and keeps removal in the row menu", () => {
    useGitStore.setState({
      prData: { [prKey]: { ...pr, source, isInMergeQueue: true, isMergeQueueEnabled: true } },
      prStacks: {},
    });
    const view = render(<PrPanel />);
    expect(screen.queryByRole("button", { name: /Merge PR/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove from merge queue" }));
    expect(baseProps.handleDequeuePr).toHaveBeenCalledOnce();

    const menu = () => screen.getByRole("button", { name: "Pull request options" });
    expect(menu()).toHaveAttribute("aria-busy", "false");
    view.rerender(<PrPanel prLoading pendingAction="dequeue" />);
    expect(menu()).toHaveAttribute("aria-busy", "true");
  });

  it("keeps marking a draft ready reachable while its stack needs a restack", () => {
    showStack([layer(41, "main", "merged"), layer(42, "layer-41", "draft")], { state: "draft" });
    render(<PrPanel />);
    expect(screen.getByRole("button", { name: "Restack" })).toBeEnabled();
    fireEvent.click(screen.getByRole("menuitem", { name: "Ready for Review" }));
    expect(baseProps.handleMarkPrReady).toHaveBeenCalledOnce();
  });

  it("merges one layer alone from the menu", () => {
    showStack([layer(41, "main"), layer(42, "layer-41")]);
    render(<PrPanel />);
    fireEvent.click(screen.getByRole("menuitem", { name: "Merge PR: Squash" }));
    expect(baseProps.handleMergePr).toHaveBeenCalledWith("squash", false);
  });

  it("applies a branch protection bypass to the current layer only", () => {
    showStack([layer(41, "main"), layer(42, "layer-41")], { mergeStateStatus: "BLOCKED" });
    render(<PrPanel bypass onBypassChange={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "Merge PR: Squash" }));
    expect(baseProps.handleMergePr).toHaveBeenCalledWith("squash", true);
    expect(baseProps.handleMergeStack).not.toHaveBeenCalled();
  });

  it("drops the bypass once nothing blocks the merge", () => {
    showStack([layer(41, "main"), layer(42, "layer-41")]);
    render(<PrPanel bypass onBypassChange={() => undefined} />);
    expect(screen.getByRole("button", { name: "Merge 2 PRs" })).toBeEnabled();
    fireEvent.click(screen.getByRole("menuitem", { name: "Merge PR: Squash" }));
    expect(baseProps.handleMergePr).toHaveBeenCalledWith("squash", false);
  });

  it("queues a stack whose checks are still running only when the branch has a queue", () => {
    const layers = [layer(41, "main"), layer(42, "layer-41")];
    const pending = { checksStatus: "PENDING", mergeStateStatus: "BLOCKED" } as const;
    showStack(layers, { ...pending, isMergeQueueEnabled: true });
    const view = render(<PrPanel />);
    expect(screen.getByRole("button", { name: "Merge 2 PRs" })).toBeEnabled();
    fireEvent.click(screen.getByRole("menuitem", { name: "Add to merge queue" }));
    expect(baseProps.handleEnqueuePr).toHaveBeenCalledOnce();
    view.unmount();

    showStack(layers, pending);
    render(<PrPanel />);
    expect(screen.getByRole("button", { name: "Merge 2 PRs" })).toBeDisabled();
  });

  it("treats a pull request into a shared branch as unstacked", () => {
    showStack([{ ...layer(41, "main", "merged"), headBranch: "develop" }, layer(42, "develop")]);
    render(<PrPanel />);
    expect(screen.queryByRole("button", { name: /^Stack / })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Merge PR: Squash" })).toBeEnabled();
    expect(screen.queryByText(/Restack/)).not.toBeInTheDocument();
  });

  it("reloads the stack together with the pull request", () => {
    showStack([layer(41, "main"), layer(42, "layer-41")]);
    const onRefreshPr = vi.fn<() => Promise<void>>(async () => undefined);
    const onRefreshStack = vi.fn<() => void>();
    render(<PrPanel onRefreshPr={onRefreshPr} onRefreshStack={onRefreshStack} />);
    onRefreshPr.mockClear();
    fireEvent.click(screen.getByRole("menuitem", { name: "Refresh" }));
    expect(onRefreshPr).toHaveBeenCalledOnce();
    expect(onRefreshStack).toHaveBeenCalledOnce();
  });
});
