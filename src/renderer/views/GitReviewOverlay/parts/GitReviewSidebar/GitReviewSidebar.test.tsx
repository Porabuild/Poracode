import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentStatus,
  GitBranchListResult,
  GitStatusResult,
  PrData,
  Project,
} from "@/shared/contracts";

const bridgeMock = vi.hoisted(() => ({
  ghPollPullRequests: async (input: { branch: string }) => {
    const pr = await bridgeMock.ghGetPrForBranch();
    return { status: "ready", prs: pr ? { [input.branch]: pr } : {}, pullRequests: [] };
  },
  gitStage: vi.fn<() => Promise<void>>(),
  gitUnstage: vi.fn<() => Promise<void>>(),
  gitRevert: vi.fn<() => Promise<void>>(),
  gitStageAll: vi.fn<() => Promise<void>>(),
  gitUnstageAll: vi.fn<() => Promise<void>>(),
  gitRevertAll: vi.fn<() => Promise<void>>(),
  gitCommit: vi.fn<() => Promise<void>>(),
  gitFetch: vi.fn<() => Promise<void>>(),
  gitListBranches: vi.fn<() => Promise<GitBranchListResult>>(),
  gitGetWorktreeSourceBranch:
    vi.fn<
      () => Promise<{ sourceBranch: string | null; commitsAhead: number; sourceAhead: number }>
    >(),
  ghGetPrForBranch: vi.fn<() => Promise<PrData | null>>(),
  ghCreatePr: vi.fn<() => Promise<PrData>>(),
  ghGetPrDetails: vi.fn<() => Promise<undefined>>(),
  forgeListPullRequestsInState: vi.fn<() => Promise<{ pullRequests: unknown[] }>>(),
  forgeEnqueuePr: vi.fn<() => Promise<void>>(),
  forgeDequeuePr: vi.fn<() => Promise<void>>(),
  generateCommitMessage: vi.fn<() => Promise<{ message: string }>>(),
  generatePrSummary: vi.fn<() => Promise<{ title: string; description: string }>>(),
}));

const linkThreadPullRequestMock = vi.hoisted(() => vi.fn<() => Promise<void>>());
const unlinkThreadPullRequestMock = vi.hoisted(() => vi.fn<() => Promise<void>>());

vi.mock("@/renderer/actions/threadPrActions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/actions/threadPrActions")>();
  return {
    ...actual,
    linkThreadPullRequest: linkThreadPullRequestMock,
    unlinkThreadPullRequest: unlinkThreadPullRequestMock,
  };
});

const toastDanger = vi.hoisted(() =>
  vi.fn<
    (
      message: string,
      options?: { actionProps?: { children?: string; onPress?: () => void } },
    ) => void
  >(),
);
const utilityAgent = vi.hoisted(
  () =>
    ({
      kind: "codex",
      label: "Codex",
      installed: true,
      authState: "authenticated",
      capabilities: {
        models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
        efforts: ["medium"],
        modelEfforts: {},
        defaultEffort: "medium",
        modes: [],
        approvalPolicies: [],
        sandboxModes: [],
        supportsResume: true,
        supportsDirectInput: true,
        supportsOneShot: true,
        liveInputMode: "terminal",
        presentationMode: "gui",
        presentationModes: ["gui"],
        bypassPermissions: { approvalPolicy: "bypassPermissions" },
        settingDefs: [],
      },
    }) satisfies AgentStatus,
);
const getCommitGenCandidatesMock = vi.hoisted(() => vi.fn<() => AgentStatus[]>());
const dropdownMenuHandlers = vi.hoisted(() => ({
  targetBranch: null as ((keys: Set<string>) => void) | null,
}));

vi.mock("@heroui/react", async () => {
  const { createContext, useContext } = await import("react");
  function Button(props: {
    children?: ReactNode | ((state: { isPending: boolean }) => ReactNode);
    className?: string;
    "aria-label"?: string;
    isDisabled?: boolean;
    isPending?: boolean;
    onPress?: () => void;
    variant?: string;
  }) {
    return (
      <button
        className={props.className}
        aria-label={props["aria-label"]}
        data-variant={props.variant}
        disabled={props.isDisabled}
        type="button"
        onClick={props.onPress}
      >
        {typeof props.children === "function"
          ? props.children({ isPending: props.isPending ?? false })
          : props.children}
      </button>
    );
  }

  function Wrapper(props: { children: ReactNode }) {
    return <div>{props.children}</div>;
  }

  const Tooltip = (props: { children: ReactNode }) => <div>{props.children}</div>;
  Tooltip.Trigger = Wrapper;
  Tooltip.Content = (props: { children: ReactNode }) => <div>{props.children}</div>;

  const Dropdown = (props: { children: ReactNode }) => <div>{props.children}</div>;
  Dropdown.Trigger = Wrapper;
  Dropdown.Popover = (props: { children: ReactNode }) => <div>{props.children}</div>;
  Dropdown.Section = (props: { children: ReactNode }) => <div>{props.children}</div>;
  Dropdown.Menu = (props: {
    children: ReactNode;
    "aria-label"?: string;
    onSelectionChange?: (keys: Set<string>) => void;
  }) => {
    if (props["aria-label"] === "Target branch") {
      dropdownMenuHandlers.targetBranch = props.onSelectionChange ?? null;
    }
    return <div role="menu">{props.children}</div>;
  };
  Dropdown.Item = (props: { children: ReactNode; "aria-label"?: string }) => (
    <div role="menuitem" aria-label={props["aria-label"]}>
      {props.children}
    </div>
  );
  Dropdown.ItemIndicator = () => <span />;

  const ButtonGroup = (props: { children: ReactNode }) => <div>{props.children}</div>;
  ButtonGroup.Separator = () => <span />;

  const Modal = {
    Backdrop: Wrapper,
    Container: Wrapper,
    Dialog: Wrapper,
    Header: Wrapper,
    Body: Wrapper,
    Footer: Wrapper,
    Icon: () => <span />,
    Heading: (props: { children: ReactNode }) => <div>{props.children}</div>,
    CloseTrigger: () => <span />,
  };

  const AlertDialog = {
    Backdrop: Wrapper,
    Container: Wrapper,
    Dialog: Wrapper,
    Header: Wrapper,
    Body: Wrapper,
    Footer: Wrapper,
    Icon: () => <span />,
    Heading: (props: { children: ReactNode }) => <div>{props.children}</div>,
    CloseTrigger: () => <span />,
  };

  const Select = (props: { children: ReactNode }) => <div>{props.children}</div>;
  Select.Trigger = (props: { children: ReactNode }) => <div>{props.children}</div>;
  Select.Value = () => <span />;
  Select.Indicator = () => <span />;
  Select.Popover = (props: { children: ReactNode }) => <div>{props.children}</div>;

  const ListBox = (props: { children: ReactNode }) => <div>{props.children}</div>;
  ListBox.Item = (props: { children: ReactNode }) => <div>{props.children}</div>;
  ListBox.ItemIndicator = () => <span />;

  const SearchField = Object.assign(Wrapper, {
    Group: Wrapper,
    SearchIcon: () => <span />,
    Input: (props: { placeholder?: string }) => <input placeholder={props.placeholder} />,
    ClearButton: () => <span />,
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
    Content: Wrapper,
    Dialog: Wrapper,
    Heading: Wrapper,
  });

  const Slider = Object.assign(Wrapper, {
    Track: Wrapper,
    Fill: Wrapper,
    Thumb: Wrapper,
    Output: Wrapper,
    Marks: Wrapper,
  });

  const TextFieldContext = createContext<{
    value?: string;
    onChange?: (value: string) => void;
  } | null>(null);

  function TextField(props: {
    children?: ReactNode;
    value?: string;
    onChange?: (value: string) => void;
  }) {
    return (
      <TextFieldContext.Provider
        value={{
          ...(props.value !== undefined ? { value: props.value } : {}),
          ...(props.onChange ? { onChange: props.onChange } : {}),
        }}
      >
        <div>{props.children}</div>
      </TextFieldContext.Provider>
    );
  }

  function MockInput(props: {
    id?: string;
    "aria-label"?: string;
    placeholder?: string;
    value?: string;
    onChange?: (event: React.ChangeEvent<HTMLInputElement>) => void;
    onKeyDown?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  }) {
    const ctx = useContext(TextFieldContext);
    const value = props.value ?? ctx?.value;
    return (
      <input
        id={props.id}
        aria-label={props["aria-label"]}
        placeholder={props.placeholder}
        value={value}
        onChange={(event) => {
          props.onChange?.(event);
          ctx?.onChange?.(event.target.value);
        }}
        onKeyDown={props.onKeyDown}
      />
    );
  }

  return {
    AlertDialog,
    Modal,
    Popover,
    Slider,
    TextField,
    Button,
    ButtonGroup,
    Dropdown,
    Input: MockInput,
    Label: (props: { children: ReactNode; htmlFor?: string }) => (
      <label htmlFor={props.htmlFor}>{props.children}</label>
    ),
    Link: Button,
    ListBox,
    SearchField,
    Select,
    Separator: () => <span />,
    useMediaQuery: () => true,

    Surface: Wrapper,
    ToggleButton: Button,
    Tooltip,
    toast: { danger: toastDanger, success: vi.fn<() => void>(), info: vi.fn<() => void>() },
  };
});

vi.mock("@/renderer/bridge", () => ({
  readBridge: () => bridgeMock,
  isWindows: () => false,
  isRemoteSession: () => false,
}));

vi.mock("@/renderer/state/agentStatusesStore", () => ({
  useAgentStatusesStore: (
    selector: (state: { agentStatuses: never[]; wslAgentStatuses: never[] }) => unknown,
  ) => selector({ agentStatuses: [], wslAgentStatuses: [] }),
}));

vi.mock("@/renderer/state/sharedSettingsStore", () => {
  const sharedSettings = {
    commitGenProvider: "codex",
    commitGenModel: "gpt-5.4",
    commitGenEffort: "medium",
    wslCommitGenProvider: "auto",
    wslCommitGenModel: "",
    wslCommitGenEffort: "",
    conflictResolverProvider: "auto",
    conflictResolverModel: "",
    conflictResolverEffort: "",
    conflictResolverFast: false,
    conflictResolverPresentationMode: "gui" as const,
    prAutomationDefault: "off" as const,
    prCreateMode: "dialog" as const,
    setPrCreateMode: vi.fn<(mode: "dialog" | "auto") => void>(),
    wslConflictResolverProvider: "auto",
    wslConflictResolverModel: "",
    wslConflictResolverEffort: "",
    wslConflictResolverFast: false,
    wslConflictResolverPresentationMode: "gui" as const,
  };
  const useSharedSettings = (selector: (state: typeof sharedSettings) => unknown) =>
    selector(sharedSettings);
  useSharedSettings.getState = () => sharedSettings;
  return { useSharedSettings };
});

vi.mock("@/renderer/components/providers/conflictResolver", () => ({
  getConflictResolverCandidates: () => [utilityAgent],
  readConflictResolverSettingsForProject: () => ({
    provider: "codex",
    model: "gpt-5.4",
    effort: "medium",
    fast: false,
    presentationMode: "gui",
  }),
  resolveConflictResolverSettingsLaunchConfig: () => ({ model: "gpt-5.4", effort: "medium" }),
}));

vi.mock("@/renderer/components/common", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/components/common")>();
  return {
    ...actual,
    SidebarButton: (props: { label: string; onPress?: () => void }) => (
      <button onClick={props.onPress} type="button">
        {props.label}
      </button>
    ),
    FileIcon: (props: { path: string }) => <span>{props.path}</span>,
    FileStatusBadge: (props: { status: string }) => <span>{props.status}</span>,
    ConfirmDialog: (props: { isOpen?: boolean; children?: ReactNode }) =>
      props.isOpen ? <div>{props.children}</div> : null,
    TextArea: (props: {
      "aria-label"?: string;
      placeholder?: string;
      value?: string;
      disabled?: boolean;
      onChange?: (event: { target: { value: string } }) => void;
    }) => (
      <textarea
        aria-label={props["aria-label"]}
        disabled={props.disabled}
        placeholder={props.placeholder}
        value={props.value}
        onChange={(event) => props.onChange?.({ target: { value: event.target.value } })}
      />
    ),
    PixelLoader: () => <span>spinner</span>,
  };
});

vi.mock("@/renderer/views/MainView/parts/AppShell/AppShell", () => ({
  useSidebar: () => ({
    isCollapsed: false,
    closingOverlay: false,
    isOverlay: false,
    collapse: () => undefined,
    expand: () => undefined,
  }),
}));

vi.mock("@/renderer/components/providers/commitGen", () => ({
  generateCommitMessageWithFallback: vi.fn<() => Promise<string>>(),
  getCommitGenCandidates: getCommitGenCandidatesMock,
  resolveCommitGenConfig: vi
    .fn<() => { model: string; effort: string; availableEfforts: string[] }>()
    .mockReturnValue({ model: "", effort: "", availableEfforts: [] }),
}));

import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { useGitReviewActionStore } from "@/renderer/state/gitReviewActionStore";
import { deriveWorktreeActionVisibility } from "@/renderer/views/MainView/parts/Sidebar/parts/useWorktreeActions";
import { GitReviewSidebar } from "./GitReviewSidebar";
import { GitTouchProvider, type GitTouchFileTarget } from "./gitTouchContext";
import type { ConflictResolverLaunchInput } from "./parts/useConflictResolver";

describe("GitReviewSidebar", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toastDanger.mockClear();
    bridgeMock.gitStage.mockResolvedValue(undefined);
    bridgeMock.gitUnstage.mockResolvedValue(undefined);
    bridgeMock.gitRevert.mockResolvedValue(undefined);
    bridgeMock.gitStageAll.mockResolvedValue(undefined);
    bridgeMock.gitUnstageAll.mockResolvedValue(undefined);
    bridgeMock.gitRevertAll.mockResolvedValue(undefined);
    bridgeMock.gitCommit.mockResolvedValue(undefined);
    bridgeMock.gitFetch.mockResolvedValue(undefined);
    bridgeMock.gitListBranches.mockResolvedValue({ current: "", branches: [] });
    bridgeMock.gitGetWorktreeSourceBranch.mockImplementation(() => new Promise(() => {}));
    bridgeMock.ghGetPrForBranch.mockResolvedValue(null);
    bridgeMock.ghGetPrDetails.mockResolvedValue(undefined);
    bridgeMock.forgeListPullRequestsInState.mockResolvedValue({ pullRequests: [] });
    bridgeMock.forgeEnqueuePr.mockResolvedValue(undefined);
    bridgeMock.forgeDequeuePr.mockResolvedValue(undefined);
    linkThreadPullRequestMock.mockResolvedValue(undefined);
    unlinkThreadPullRequestMock.mockResolvedValue(undefined);
    bridgeMock.ghCreatePr.mockResolvedValue({
      number: 581,
      state: "open",
      title: "feature/worktree",
      url: "https://github.com/example/poracode/pull/581",
      baseBranch: "master",
      isDraft: false,
      updatedAt: "2026-08-18T00:00:00.000Z",
    });
    bridgeMock.generateCommitMessage.mockResolvedValue({ message: "generated" });
    bridgeMock.generatePrSummary.mockResolvedValue({
      title: "Generated worktree PR",
      description: "Generated description",
    });
    getCommitGenCandidatesMock.mockReturnValue([]);
    dropdownMenuHandlers.targetBranch = null;
    useAppStore.setState({ threads: [] });
    useGitStore.setState({
      branches: {},
      ghAvailable: {},
      prData: {},
      prDetails: {},
      worktreeSourceInfo: {},
      statuses: {},
      worktreeStatuses: {},
      githubPollingProblems: {},
      prLookupErrors: {},
    });
    useGitReviewActionStore.setState({ panels: {} });
  });

  it("renders worktree changes from the provided git status", () => {
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "windows", path: "C:\\repo-worktree" },
    };

    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch: "feature/worktree",
      tracking: "",
      hasRemote: false,
      remoteInfo: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [
        {
          path: "src/worktree-only.ts",
          status: "M",
          staged: false,
          insertions: 8,
          deletions: 3,
        },
      ],
      totalInsertions: 8,
      totalDeletions: 3,
    };

    useGitStore.getState().setStatus(project.id, gitStatus);

    render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        refreshKey={0}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    expect(screen.getByText("worktree-only.ts")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Commit message (Ctrl+Enter)")).toBeInTheDocument();
    expect(screen.queryByText("main-only.ts")).not.toBeInTheDocument();
  });

  it("keeps remote routing when resolving the PR target branch", async () => {
    const project: Project = {
      id: "remote:desktop-1:project:project-1",
      remoteServerId: "desktop-1",
      remoteId: "project-1",
      name: "Remote Poracode",
      createdAt: new Date().toISOString(),
      location: {
        kind: "windows",
        path: "C:\\repo-worktree",
        remoteServerId: "desktop-1",
      },
    };
    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch: "feature/remote",
      tracking: "",
      hasRemote: true,
      remoteInfo: {
        url: "https://github.com/example/poracode.git",
        platform: "github",
        owner: "example",
        repo: "poracode",
      },
      ahead: 0,
      behind: 0,
      staged: [
        {
          path: "src/remote-change.ts",
          status: "M",
          staged: true,
          insertions: 1,
          deletions: 0,
        },
      ],
      unstaged: [],
      totalInsertions: 1,
      totalDeletions: 0,
    };

    bridgeMock.gitGetWorktreeSourceBranch.mockResolvedValue({
      sourceBranch: "main",
      commitsAhead: 1,
      sourceAhead: 0,
    });
    useGitStore.setState({ ghAvailable: { [project.id]: true } });

    render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        refreshKey={0}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    await waitFor(() =>
      expect(bridgeMock.gitGetWorktreeSourceBranch).toHaveBeenCalledWith({
        projectLocation: {
          kind: "windows",
          path: "C:\\repo-worktree",
          remoteServerId: "desktop-1",
        },
        branch: "feature/remote",
      }),
    );
    expect(await screen.findByText("Commit & Create PR")).toBeInTheDocument();
  });

  it("virtualizes long staged and unstaged file lists independently", async () => {
    const clientHeightSpy = vi
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockReturnValue(240);
    const offsetHeightSpy = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        return this.classList.contains("overflow-y-auto") ? 240 : 24;
      });
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        const height = this.classList.contains("overflow-y-auto") ? 240 : 24;
        return {
          x: 0,
          y: 0,
          top: 0,
          right: 320,
          bottom: height,
          left: 0,
          width: 320,
          height,
          toJSON: () => ({}),
        };
      });

    try {
      const project: Project = {
        id: "project-1",
        name: "Poracode",
        createdAt: new Date().toISOString(),
        location: { kind: "windows", path: "C:\\repo" },
      };
      const gitStatus: GitStatusResult = {
        isRepo: true,
        branch: "feature",
        tracking: "",
        hasRemote: false,
        remoteInfo: null,
        ahead: 0,
        behind: 0,
        staged: Array.from({ length: 100 }, (_, index) => ({
          path: `src/staged-${index.toString().padStart(3, "0")}.ts`,
          status: "M",
          staged: true,
          insertions: 1,
          deletions: 0,
        })),
        unstaged: Array.from({ length: 100 }, (_, index) => ({
          path: `src/unstaged-${index.toString().padStart(3, "0")}.ts`,
          status: "M",
          staged: false,
          insertions: 1,
          deletions: 0,
        })),
        totalInsertions: 200,
        totalDeletions: 0,
      };

      const { container } = render(
        <GitReviewSidebar
          project={project}
          gitStatus={gitStatus}
          selectedFile={null}
          selectedStaged={false}
          refreshKey={0}
          onSelectFile={() => undefined}
          onClose={() => undefined}
          onRefresh={() => undefined}
          mode="panel"
        />,
      );

      await waitFor(() => {
        const sizers = [...container.querySelectorAll<HTMLElement>("div.relative.min-w-0")].filter(
          (element) => Number.parseInt(element.style.height, 10) > 2000,
        );
        expect(sizers).toHaveLength(2);
      });
      expect(screen.queryByText("src/staged-099.ts")).not.toBeInTheDocument();
      expect(screen.queryByText("src/unstaged-099.ts")).not.toBeInTheDocument();

      // Rows must be offset with `top`; a transform would shift the sticky
      // header of an expanded row away from the scroll container's top edge.
      const rows = [...container.querySelectorAll<HTMLElement>("[data-index]")];
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.style.transform === "")).toBe(true);
      expect(rows.some((row) => row.style.top !== "" && row.style.top !== "0px")).toBe(true);
    } finally {
      clientHeightSpy.mockRestore();
      offsetHeightSpy.mockRestore();
      rectSpy.mockRestore();
    }
  });

  it("mounts panel row actions only while the row is hovered or focused", () => {
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "windows", path: "C:\\repo" },
    };
    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch: "feature",
      tracking: "",
      hasRemote: false,
      remoteInfo: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [
        {
          path: "src/actions.ts",
          status: "M",
          staged: false,
          insertions: 1,
          deletions: 0,
        },
      ],
      totalInsertions: 1,
      totalDeletions: 0,
    };

    render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        refreshKey={0}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
        mode="panel"
      />,
    );

    const row = screen.getByText("actions.ts").closest('[role="button"]');
    expect(row).not.toBeNull();
    expect(screen.queryByTitle("Open in editor")).not.toBeInTheDocument();
    fireEvent.pointerMove(row!);
    expect(screen.getByTitle("Open in editor")).toBeInTheDocument();
    fireEvent.pointerLeave(row!);
    expect(screen.queryByTitle("Open in editor")).not.toBeInTheDocument();
    fireEvent.focus(row!);
    expect(screen.getByTitle("Open in editor")).toBeInTheDocument();
  });

  it("uses Git's merge message as an editable commit template", async () => {
    const project: Project = {
      id: "merge-project",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "windows", path: "C:\\repo-worktree" },
    };
    const status = (mergeMessage: string): GitStatusResult => ({
      isRepo: true,
      branch: "feature",
      tracking: "origin/feature",
      hasRemote: true,
      remoteInfo: null,
      ahead: 0,
      behind: 1,
      staged: [
        {
          path: "src/merged.ts",
          status: "M",
          staged: true,
          insertions: 1,
          deletions: 0,
        },
      ],
      unstaged: [],
      totalInsertions: 1,
      totalDeletions: 0,
      mergeInProgress: true,
      mergeMessage,
      conflictFiles: [
        {
          path: "src/conflict.ts",
          status: "U",
          staged: false,
          insertions: 1,
          deletions: 1,
        },
      ],
    });
    const firstStatus = status("Merge branch 'main' into feature");
    const view = render(
      <GitReviewSidebar
        project={project}
        gitStatus={firstStatus}
        selectedFile={null}
        selectedStaged={false}
        refreshKey={0}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    const input = screen.getByLabelText("Commit message");
    await waitFor(() => expect(input).toHaveValue("Merge branch 'main' into feature"));

    view.rerender(
      <GitReviewSidebar
        project={project}
        gitStatus={status("Merge branch 'develop' into feature")}
        selectedFile={null}
        selectedStaged={false}
        refreshKey={1}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );
    await waitFor(() => expect(input).toHaveValue("Merge branch 'develop' into feature"));

    fireEvent.change(input, { target: { value: "Custom merge message" } });
    view.rerender(
      <GitReviewSidebar
        project={project}
        gitStatus={status("Merge branch 'release' into feature")}
        selectedFile={null}
        selectedStaged={false}
        refreshKey={2}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );
    await waitFor(() => expect(input).toHaveValue("Custom merge message"));

    fireEvent.change(input, { target: { value: "" } });
    view.rerender(
      <GitReviewSidebar
        project={project}
        gitStatus={status("Merge branch 'release' into feature")}
        selectedFile={null}
        selectedStaged={false}
        refreshKey={3}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );
    await waitFor(() => expect(input).toHaveValue(""));
  });

  it("does not replace a commit message typed before the conflict", async () => {
    useGitReviewActionStore.getState().patch("typed-project", {
      commitMessage: "Keep my message",
    });
    const project: Project = {
      id: "typed-project",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "windows", path: "C:\\repo" },
    };
    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch: "feature",
      tracking: "",
      hasRemote: false,
      remoteInfo: null,
      ahead: 0,
      behind: 0,
      staged: [
        {
          path: "src/merged.ts",
          status: "M",
          staged: true,
          insertions: 1,
          deletions: 0,
        },
      ],
      unstaged: [],
      totalInsertions: 1,
      totalDeletions: 0,
      mergeInProgress: true,
      mergeMessage: "Merge branch 'main' into feature",
      conflictFiles: [],
    };

    render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        refreshKey={0}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    await waitFor(() =>
      expect(screen.getByLabelText("Commit message")).toHaveValue("Keep my message"),
    );
  });

  it("reports failed file staging before refreshing the git state", async () => {
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "windows", path: "C:\\repo" },
    };
    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch: "feature",
      tracking: "",
      hasRemote: false,
      remoteInfo: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [
        {
          path: "src/app.ts",
          status: "M",
          staged: false,
          insertions: 4,
          deletions: 1,
        },
      ],
      totalInsertions: 4,
      totalDeletions: 1,
    };
    const onRefresh = vi.fn<() => void>();
    bridgeMock.gitStage.mockRejectedValueOnce(new Error("stage failed"));
    useGitStore.getState().setStatus(project.id, gitStatus);

    render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        refreshKey={0}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={onRefresh}
      />,
    );

    fireEvent.click(screen.getByTitle("Stage"));

    await waitFor(() => {
      expect(toastDanger).toHaveBeenCalledWith("stage failed");
    });
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("shows an init action when the location is not a git repository", async () => {
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "windows", path: "C:\\repo" },
    };
    const gitStatus: GitStatusResult = {
      isRepo: false,
      branch: "",
      tracking: "",
      hasRemote: false,
      remoteInfo: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      totalInsertions: 0,
      totalDeletions: 0,
    };
    const onInitRepository = vi.fn<() => void>();

    render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        refreshKey={0}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
        onInitRepository={onInitRepository}
      />,
    );

    expect(screen.getByText("Not a git repository")).toBeInTheDocument();
    expect(screen.queryByText("No changes")).not.toBeInTheDocument();

    const initButton = screen.getByRole("button", { name: "Initialize Repository" });

    expect(initButton).toHaveAttribute("data-variant", "tertiary");

    await act(async () => {
      fireEvent.click(initButton);
    });

    expect(onInitRepository).toHaveBeenCalledOnce();
  });

  it("shows the pixel loader while init is pending", async () => {
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "windows", path: "C:\\repo" },
    };
    const gitStatus: GitStatusResult = {
      isRepo: false,
      branch: "",
      tracking: "",
      hasRemote: false,
      remoteInfo: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      totalInsertions: 0,
      totalDeletions: 0,
    };
    const onInitRepository = vi.fn<() => Promise<void>>(() => new Promise(() => {}));

    render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        refreshKey={0}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
        onInitRepository={onInitRepository}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Initialize Repository" }));

    await waitFor(() => expect(screen.getByText("spinner")).toBeInTheDocument());
  });

  it("shows a clean working tree state after the repo has no changes", () => {
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "windows", path: "C:\\repo" },
    };
    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch: "master",
      tracking: "",
      hasRemote: false,
      remoteInfo: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      totalInsertions: 0,
      totalDeletions: 0,
    };

    render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        refreshKey={0}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    expect(screen.getByText("Working tree clean")).toBeInTheDocument();
    expect(
      screen.getByText("No remote configured. Add a remote to enable push and pull."),
    ).toBeInTheDocument();
    expect(screen.queryByText("No changes")).not.toBeInTheDocument();
  });

  it("routes conflict file actions through the touch menu when provided", () => {
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "windows", path: "C:\\repo" },
    };
    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch: "feature",
      tracking: "",
      hasRemote: false,
      remoteInfo: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      totalInsertions: 4,
      totalDeletions: 2,
      mergeInProgress: true,
      conflictFiles: [
        {
          path: "src/conflict.ts",
          status: "UU",
          staged: false,
          insertions: 4,
          deletions: 2,
        },
      ],
    };
    const openFileMenu = vi.fn<(target: GitTouchFileTarget) => void>();
    const openGroupMenu = vi.fn<() => void>();

    render(
      <GitTouchProvider value={{ openFileMenu, openGroupMenu }}>
        <GitReviewSidebar
          project={project}
          gitStatus={gitStatus}
          selectedFile={null}
          selectedStaged={false}
          refreshKey={0}
          onSelectFile={() => undefined}
          onClose={() => undefined}
          onRefresh={() => undefined}
          mode="overlay"
        />
      </GitTouchProvider>,
    );

    expect(screen.queryByTitle("Open in editor")).not.toBeInTheDocument();

    // No kebab on touch: press-and-hold (contextmenu) the row opens the sheet.
    fireEvent.contextMenu(screen.getByRole("button", { name: /conflict\.ts/i }));

    expect(openFileMenu).toHaveBeenCalledWith({
      path: "src/conflict.ts",
      staged: false,
      status: "UU",
      insertions: 4,
      deletions: 2,
    });
  });

  it("uses touch-sized expandable rows and long-press actions in panel mode", () => {
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "posix", path: "/repo" },
    };
    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch: "feature",
      tracking: "",
      hasRemote: false,
      remoteInfo: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [
        {
          path: "src/touch-row.ts",
          status: "M",
          staged: false,
          insertions: 3,
          deletions: 1,
        },
      ],
      totalInsertions: 3,
      totalDeletions: 1,
    };
    useGitStore.getState().setStatus(project.id, gitStatus);
    const openFileMenu = vi.fn<(target: GitTouchFileTarget) => void>();

    render(
      <GitTouchProvider value={{ openFileMenu, openGroupMenu: () => undefined }}>
        <GitReviewSidebar
          project={project}
          gitStatus={gitStatus}
          selectedFile={null}
          selectedStaged={false}
          refreshKey={0}
          onSelectFile={() => undefined}
          onClose={() => undefined}
          onRefresh={() => undefined}
          mode="panel"
          statusKey={project.id}
        />
      </GitTouchProvider>,
    );

    const row = screen.getByRole("button", { name: /touch-row\.ts/i });
    expect(row).toHaveClass("min-h-[2.75rem]");

    fireEvent.contextMenu(row);
    expect(openFileMenu).toHaveBeenCalledWith({
      path: "src/touch-row.ts",
      staged: false,
      status: "M",
      insertions: 3,
      deletions: 1,
    });
  });

  it("uses the conflict resolver launch override when provided", () => {
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "windows", path: "C:\\repo" },
    };
    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch: "feature",
      tracking: "",
      hasRemote: false,
      remoteInfo: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      totalInsertions: 4,
      totalDeletions: 2,
      mergeInProgress: true,
      conflictFiles: [
        {
          path: "src/conflict.ts",
          status: "UU",
          staged: false,
          insertions: 4,
          deletions: 2,
        },
      ],
    };
    const onLaunchConflictResolverThread = vi.fn<(input: ConflictResolverLaunchInput) => void>();

    render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        refreshKey={0}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
        worktreePath={"C:\\repo-worktree"}
        worktreeBranch="feature"
        onLaunchConflictResolverThread={onLaunchConflictResolverThread}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Fix in Agent" }));

    expect(onLaunchConflictResolverThread).toHaveBeenCalledWith({
      agentKind: "codex",
      config: {
        model: "gpt-5.4",
        effort: "medium",
        approvalPolicy: "bypassPermissions",
      },
      prompt: expect.stringContaining("src/conflict.ts"),
      presentationMode: "gui",
      existingWorktreePath: "C:\\repo-worktree",
      worktreeBranch: "feature",
    });
  });

  it("adds a remote from the clean working tree state", async () => {
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "windows", path: "C:\\repo" },
    };
    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch: "master",
      tracking: "",
      hasRemote: false,
      remoteInfo: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      totalInsertions: 0,
      totalDeletions: 0,
    };
    const onAddRemote = vi
      .fn<(remote: string, url: string) => Promise<boolean>>()
      .mockResolvedValue(true);

    render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        refreshKey={0}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
        onAddRemote={onAddRemote}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Add Remote" }));
    fireEvent.change(screen.getByLabelText("Remote name"), { target: { value: " upstream " } });
    fireEvent.change(screen.getByLabelText("Remote URL"), {
      target: { value: " git@github.com:example/poracode.git " },
    });
    const addButtons = screen.getAllByRole("button", { name: "Add Remote" });
    fireEvent.click(addButtons[addButtons.length - 1]!);

    await waitFor(() =>
      expect(onAddRemote).toHaveBeenCalledWith("upstream", "git@github.com:example/poracode.git"),
    );
    await waitFor(() => expect(screen.queryByLabelText("Remote URL")).not.toBeInTheDocument());
  });

  it("moves worktree merge actions into the branch row menu", async () => {
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "windows", path: "C:\\repo-worktree" },
    };

    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch: "feature/worktree",
      tracking: "origin/feature/worktree",
      hasRemote: true,
      remoteInfo: {
        url: "https://github.com/example/poracode.git",
        platform: "github",
        owner: "example",
        repo: "poracode",
      },
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      totalInsertions: 0,
      totalDeletions: 0,
    };

    bridgeMock.gitGetWorktreeSourceBranch.mockResolvedValue({
      sourceBranch: "main",
      commitsAhead: 1,
      sourceAhead: 0,
    });
    const setWorktreeSourceInfo = vi.spyOn(useGitStore.getState(), "setWorktreeSourceInfo");
    useGitStore.setState({ ghAvailable: { [project.id]: true } });

    render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        worktreeBranch="feature/worktree"
        worktreePath="C:\\repo-worktree"
        refreshKey={1}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    await waitFor(() =>
      expect(setWorktreeSourceInfo).toHaveBeenCalledWith(expect.stringContaining("repo-worktree"), {
        sourceBranch: "main",
        commitsAhead: 1,
        sourceAhead: 0,
      }),
    );
    const branchMenu = screen
      .getAllByRole("menu")
      .find((menu) => within(menu).queryByText("Merge Worktree"));
    expect(within(branchMenu!).getByText("Merge Locally & Remove Worktree")).toBeInTheDocument();
    expect(screen.queryByText("Merge & Remove Worktree")).not.toBeInTheDocument();
  });

  it("uses the branch name instead of the remote ref as the PR base", async () => {
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "windows", path: "C:\\repo-worktree" },
    };
    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch: "feature/worktree",
      tracking: "origin/feature/worktree",
      hasRemote: true,
      remoteInfo: {
        url: "https://github.com/example/poracode.git",
        platform: "github",
        owner: "example",
        repo: "poracode",
      },
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      totalInsertions: 0,
      totalDeletions: 0,
    };

    bridgeMock.gitGetWorktreeSourceBranch.mockResolvedValue({
      sourceBranch: "origin/master",
      commitsAhead: 2,
      sourceAhead: 0,
    });
    const branches: GitBranchListResult = {
      current: "feature/worktree",
      branches: [
        {
          name: "develop",
          current: false,
          commit: "alternate",
          isRemote: false,
        },
        {
          name: "master",
          current: false,
          commit: "base",
          isRemote: true,
          remote: "origin",
        },
      ],
    };
    bridgeMock.gitListBranches
      .mockRejectedValueOnce(new Error("branch discovery failed"))
      .mockResolvedValue(branches);
    getCommitGenCandidatesMock.mockReturnValue([utilityAgent]);
    let resolveSummary!: (value: { title: string; description: string }) => void;
    bridgeMock.generatePrSummary.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSummary = resolve;
        }),
    );
    useGitStore.setState({ ghAvailable: { [project.id]: true } });

    render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        worktreeBranch="feature/worktree"
        worktreePath="C:\\repo-worktree"
        refreshKey={1}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    await waitFor(() => expect(toastDanger).toHaveBeenCalled());
    const retryAction = toastDanger.mock.calls.at(-1)?.[1]?.actionProps;
    expect(retryAction?.children).toBe("Retry");
    act(() => retryAction?.onPress?.());

    expect(await screen.findByRole("button", { name: "master" })).toBeInTheDocument();
    expect(screen.getAllByText("master")).toHaveLength(2);
    act(() => dropdownMenuHandlers.targetBranch?.(new Set(["develop"])));
    expect(screen.getByRole("button", { name: "develop" })).toBeInTheDocument();
    act(() => dropdownMenuHandlers.targetBranch?.(new Set(["master"])));
    expect(screen.getByRole("button", { name: "master" })).toBeInTheDocument();
    const createButtons = screen.getAllByRole("button", { name: "Create PR" });
    fireEvent.click(createButtons[0]!);
    fireEvent.click(screen.getByRole("button", { name: "Generate PR summary" }));

    await waitFor(() =>
      expect(bridgeMock.generatePrSummary).toHaveBeenCalledWith(
        expect.objectContaining({
          branch: "feature/worktree",
          baseBranch: "origin/master",
        }),
      ),
    );
    expect(
      screen.getAllByRole("status").every((status) => status.textContent?.includes("Summarizing…")),
    ).toBe(true);
    await act(async () => {
      resolveSummary({
        title: "Generated worktree PR",
        description: "Generated description",
      });
    });
    fireEvent.click(screen.getAllByRole("button", { name: "Create PR" }).at(-1)!);
    await waitFor(() =>
      expect(bridgeMock.ghCreatePr).toHaveBeenCalledWith({
        projectLocation: project.location,
        branch: "feature/worktree",
        baseBranch: "master",
        title: "Generated worktree PR",
        body: "Generated description",
        isDraft: false,
      }),
    );
    expect(bridgeMock.gitListBranches).toHaveBeenCalledWith({
      projectLocation: project.location,
      includeRemote: true,
    });
  });

  it("shows why a PR lookup failed instead of offering Create PR", async () => {
    const worktreePath = "C:\\repo-worktree";
    const branch = "feature/worktree";
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "windows", path: worktreePath },
    };
    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch,
      tracking: `origin/${branch}`,
      hasRemote: true,
      remoteInfo: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      totalInsertions: 0,
      totalDeletions: 0,
    };
    bridgeMock.gitListBranches.mockResolvedValue({
      current: branch,
      branches: [{ name: "main", current: false, isRemote: false, commit: "abc" }],
    });
    bridgeMock.gitGetWorktreeSourceBranch.mockResolvedValue({
      sourceBranch: "main",
      commitsAhead: 1,
      sourceAhead: 0,
    });
    bridgeMock.ghGetPrForBranch.mockRejectedValue(
      new Error(
        "GraphQL: Could not resolve to a Repository with the name 'acme/app'. (repository)",
      ),
    );
    useGitStore.setState({
      ghAvailable: { [project.id]: true },
      worktreeStatuses: { [worktreePath]: gitStatus },
    });
    const onRefresh = vi.fn<() => void>();

    render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        worktreeBranch={branch}
        worktreePath={worktreePath}
        refreshKey={1}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={onRefresh}
        statusKey={worktreePath}
      />,
    );

    const notice = await screen.findByTestId("pr-lookup-error");
    expect(notice).toHaveTextContent("Pull request lookup failed");
    expect(notice).toHaveTextContent("The current GitHub account can't access acme/app");
    expect(notice).toHaveTextContent("acme/app");
    // Wait for everything else Create PR depends on.
    await waitFor(() =>
      expect(useGitStore.getState().worktreeSourceInfo[worktreePath]?.sourceBranch).toBe("main"),
    );
    const offersPr = () =>
      deriveWorktreeActionVisibility(useGitStore.getState(), project.id, worktreePath).showCreatePr;
    expect(screen.queryByRole("button", { name: "More pull request options" })).toBeNull();
    expect(offersPr()).toBe(false);

    // A lookup that finds no PR makes the offer honest again.
    bridgeMock.ghGetPrForBranch.mockResolvedValue(null);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByRole("button", { name: "More pull request options" }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("pr-lookup-error")).toBeNull();
    expect(onRefresh).toHaveBeenCalledOnce();
    expect(offersPr()).toBe(true);
  });

  it("hides Create PR when the branch still points at the latest merged PR commit", async () => {
    const worktreePath = "C:\\repo-worktree";
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "windows", path: "C:\\repo-worktree" },
    };
    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch: "feature/worktree",
      headSha: "merged-head",
      tracking: "origin/feature/worktree",
      hasRemote: true,
      remoteInfo: {
        url: "https://github.com/example/poracode.git",
        platform: "github",
        owner: "example",
        repo: "poracode",
      },
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      totalInsertions: 0,
      totalDeletions: 0,
    };
    const mergedPr: PrData = {
      number: 429,
      state: "merged",
      headSha: "merged-head",
      title: "Add GitHub Actions workflow management view",
      url: "https://github.com/example/poracode/pull/429",
      baseBranch: "master",
      isDraft: false,
      updatedAt: "2026-07-30T00:00:00.000Z",
    };

    bridgeMock.gitGetWorktreeSourceBranch.mockResolvedValue({
      sourceBranch: "master",
      commitsAhead: 1,
      sourceAhead: 0,
    });
    const response = Promise.withResolvers<PrData | null>();
    bridgeMock.ghGetPrForBranch.mockReturnValueOnce(response.promise);
    useGitStore.setState({ ghAvailable: { [project.id]: true } });

    const { rerender } = render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        worktreeBranch="feature/worktree"
        worktreePath={worktreePath}
        refreshKey={1}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    await act(async () => {
      useGitStore.getState().setPrData(worktreePath, mergedPr);
      response.resolve(null);
      await response.promise;
    });

    expect(
      await screen.findByText("#429 - Add GitHub Actions workflow management view"),
    ).toBeInTheDocument();
    expect(
      screen
        .getAllByRole("button", { name: "Create PR" })
        .some((button) => button.classList.contains("flex-1")),
    ).toBe(false);

    rerender(
      <GitReviewSidebar
        project={project}
        gitStatus={{ ...gitStatus, headSha: "new-pushed-head" }}
        selectedFile={null}
        selectedStaged={false}
        worktreeBranch="feature/worktree"
        worktreePath={worktreePath}
        refreshKey={1}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    expect(
      screen
        .getAllByRole("button", { name: "Create PR" })
        .some((button) => button.classList.contains("flex-1")),
    ).toBe(true);
  });

  it("does not show the removed merge section while worktree source info is still loading", () => {
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "windows", path: "C:\\repo-worktree" },
    };

    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch: "feature/worktree",
      tracking: "",
      hasRemote: false,
      remoteInfo: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      totalInsertions: 0,
      totalDeletions: 0,
    };

    bridgeMock.gitGetWorktreeSourceBranch.mockImplementation(() => new Promise(() => {}));

    render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        worktreeBranch="feature/worktree"
        worktreePath="C:\\repo-worktree"
        refreshKey={1}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    expect(screen.queryByText("spinner")).not.toBeInTheDocument();
    expect(screen.queryByText("Merge & Remove Worktree")).not.toBeInTheDocument();
  });

  it("hides pull from source when the worktree is already up to date with its source branch", async () => {
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "windows", path: "C:\\repo-worktree" },
    };

    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch: "feature/worktree",
      tracking: "",
      hasRemote: false,
      remoteInfo: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [
        {
          path: "src/worktree-only.ts",
          status: "M",
          staged: false,
          insertions: 1,
          deletions: 0,
        },
      ],
      totalInsertions: 1,
      totalDeletions: 0,
    };

    bridgeMock.gitGetWorktreeSourceBranch.mockResolvedValue({
      sourceBranch: "main",
      commitsAhead: 0,
      sourceAhead: 0,
    });
    const setWorktreeSourceInfo = vi.spyOn(useGitStore.getState(), "setWorktreeSourceInfo");

    render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        worktreeBranch="feature/worktree"
        worktreePath="C:\\repo-worktree"
        refreshKey={1}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    await waitFor(() =>
      expect(setWorktreeSourceInfo).toHaveBeenCalledWith(expect.stringContaining("repo-worktree"), {
        sourceBranch: "main",
        commitsAhead: 0,
        sourceAhead: 0,
      }),
    );
    expect(screen.queryByText("Pull from main (0)")).not.toBeInTheDocument();
  });

  it("shows pull from source when the source branch is ahead", async () => {
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "windows", path: "C:\\repo-worktree" },
    };

    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch: "feature/worktree",
      tracking: "",
      hasRemote: false,
      remoteInfo: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [
        {
          path: "src/worktree-only.ts",
          status: "M",
          staged: false,
          insertions: 1,
          deletions: 0,
        },
      ],
      totalInsertions: 1,
      totalDeletions: 0,
    };

    bridgeMock.gitGetWorktreeSourceBranch.mockResolvedValue({
      sourceBranch: "main",
      commitsAhead: 0,
      sourceAhead: 2,
    });
    const setWorktreeSourceInfo = vi.spyOn(useGitStore.getState(), "setWorktreeSourceInfo");

    render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        worktreeBranch="feature/worktree"
        worktreePath="C:\\repo-worktree"
        refreshKey={1}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    await waitFor(() =>
      expect(setWorktreeSourceInfo).toHaveBeenCalledWith(expect.stringContaining("repo-worktree"), {
        sourceBranch: "main",
        commitsAhead: 0,
        sourceAhead: 2,
      }),
    );
    expect(screen.getByText("Pull from main (2)")).toBeInTheDocument();
  });

  it("shows queued position, Remove from merge queue, and hides Update branch when queued", async () => {
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "posix", path: "/repo" },
    };
    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch: "feature/queued",
      tracking: "origin/feature/queued",
      hasRemote: true,
      remoteInfo: {
        platform: "github",
        owner: "example",
        repo: "poracode",
        url: "https://github.com/example/poracode",
      },
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      totalInsertions: 0,
      totalDeletions: 0,
    };
    const prKey = "/wt/queued";
    useGitStore.setState({
      ghAvailable: { "project-1": true },
      prData: {
        [prKey]: {
          number: 77,
          state: "open",
          title: "Queued PR",
          url: "https://github.com/example/poracode/pull/77",
          baseBranch: "main",
          isDraft: false,
          isMergeQueueEnabled: true,
          isInMergeQueue: true,
          mergeStateStatus: "BEHIND",
          mergeQueue: { state: "QUEUED", position: 2 },
          updatedAt: "2026-10-01T00:00:00.000Z",
        },
      },
      prDetails: {
        "project-1#77": {
          number: 77,
          title: "Queued PR",
          body: "",
          baseBranch: "main",
          headBranch: "feature/queued",
          additions: 1,
          deletions: 0,
          changedFiles: 1,
          comments: [],
          reviews: [],
          commits: [],
          checks: [],
          isInMergeQueue: true,
          mergeQueue: { state: "QUEUED", position: 2 },
        },
      },
    });

    const { rerender } = render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        worktreeBranch="feature/queued"
        worktreePath="/wt/queued"
        refreshKey={1}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    expect(screen.getByRole("button", { name: "Queued #2" })).toBeInTheDocument();
    expect(screen.getByText("#2")).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Remove from merge queue" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update branch" })).not.toBeInTheDocument();

    act(() => {
      useGitStore.setState({
        prData: {
          [prKey]: {
            ...useGitStore.getState().prData[prKey]!,
            isInMergeQueue: false,
          },
        },
        prDetails: {
          "project-1#77": {
            ...useGitStore.getState().prDetails["project-1#77"]!,
            isInMergeQueue: false,
            mergeQueueRemoval: {
              id: "rem-1",
              reason: "checks-failed",
              removedAt: "2026-10-01T01:00:00.000Z",
            },
          },
        },
      });
    });
    rerender(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        worktreeBranch="feature/queued"
        worktreePath="/wt/queued"
        refreshKey={2}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    expect(screen.getByText("Removed from merge queue: checks failed")).toBeInTheDocument();
  });

  it("renders linked PRs for threadId and auto-links newly created PRs", async () => {
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "posix", path: "/repo" },
    };
    const gitStatus: GitStatusResult = {
      isRepo: true,
      branch: "feature/worktree",
      tracking: "origin/feature/worktree",
      hasRemote: true,
      remoteInfo: {
        platform: "github",
        owner: "example",
        repo: "poracode",
        url: "https://github.com/example/poracode",
      },
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      totalInsertions: 0,
      totalDeletions: 0,
    };
    useAppStore.setState({
      threads: [
        {
          id: "thread-1",
          projectId: "project-1",
          worktreePath: "/wt/feature",
          title: "Multi PR thread",
          agentKind: "codex",
          config: { model: "default" },
          status: "idle",
          attention: "none",
          canResumeWithConfig: true,
          archived: false,
          done: false,
          starred: false,
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-01T00:00:00.000Z",
          pullRequests: [
            {
              projectId: "project-1",
              repository: "example/poracode",
              number: 101,
              url: "https://github.com/example/poracode/pull/101",
              source: "manual",
              title: "Linked PR 101",
              state: "open",
              isDraft: false,
              linkedAt: "2026-10-01T00:00:00.000Z",
              updatedAt: "2026-10-01T00:00:00.000Z",
            },
          ],
        },
      ],
    });
    useGitStore.setState({
      ghAvailable: { "project-1": true },
    });
    bridgeMock.gitGetWorktreeSourceBranch.mockResolvedValue({
      sourceBranch: "origin/main",
      commitsAhead: 2,
      sourceAhead: 0,
    });
    bridgeMock.gitListBranches.mockResolvedValue({
      current: "feature/worktree",
      branches: [
        { name: "main", current: false, commit: "base", isRemote: true, remote: "origin" },
        { name: "feature/worktree", current: true, commit: "head", isRemote: false },
      ],
    });
    getCommitGenCandidatesMock.mockReturnValue([utilityAgent]);
    bridgeMock.ghCreatePr.mockResolvedValueOnce({
      number: 582,
      state: "open",
      title: "Created PR",
      url: "https://github.com/example/poracode/pull/582",
      baseBranch: "main",
      isDraft: false,
      updatedAt: "2026-10-01T00:00:00.000Z",
      source: {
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
          rebaseBranch: false,
          edit: true,
          checks: true,
          reviewThreads: true,
          expectedHeadMerge: true,
          autoMerge: true,
          autoFix: true,
          adminMerge: true,
        },
      },
    });

    render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        worktreeBranch="feature/worktree"
        worktreePath="/wt/feature"
        threadId="thread-1"
        refreshKey={1}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Pull requests/ }));
    expect(screen.getByText("Linked PR 101")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Link PR…" }).length).toBeGreaterThan(0);

    expect(await screen.findByRole("button", { name: "main" })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Create PR" })[0]!);
    fireEvent.click(screen.getByRole("button", { name: "Generate PR summary" }));
    await waitFor(() => expect(bridgeMock.generatePrSummary).toHaveBeenCalled());
    fireEvent.click(screen.getAllByRole("button", { name: "Create PR" }).at(-1)!);

    await waitFor(() => {
      expect(linkThreadPullRequestMock).toHaveBeenCalledWith(
        "thread-1",
        expect.objectContaining({ number: 582, source: "created" }),
        { force: true },
      );
    });
  });

  it("offers queue actions on linked PRs from snapshot flags when the current branch has no PR source", async () => {
    const project: Project = {
      id: "project-1",
      name: "Poracode",
      location: { kind: "posix", path: "/repo" },
      createdAt: "2026-10-01T00:00:00.000Z",
    };
    const gitStatus: GitStatusResult = {
      isRepo: true,
      hasRemote: true,
      remoteInfo: {
        platform: "github",
        owner: "example",
        repo: "poracode",
        url: "https://github.com/example/poracode.git",
      },
      branch: "main",
      tracking: "origin/main",
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      totalInsertions: 0,
      totalDeletions: 0,
    };
    useAppStore.setState({
      threads: [
        {
          id: "main-thread",
          projectId: "project-1",
          title: "Main branch multi-PR",
          agentKind: "codex",
          config: { model: "default" },
          status: "idle",
          attention: "none",
          canResumeWithConfig: true,
          archived: false,
          done: false,
          starred: false,
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-01T00:00:00.000Z",
          pullRequests: [
            {
              projectId: "project-1",
              repository: "example/poracode",
              number: 201,
              url: "https://github.com/example/poracode/pull/201",
              source: "manual",
              title: "Queued linked PR",
              state: "open",
              isDraft: false,
              isInMergeQueue: true,
              mergeQueue: { state: "awaiting-checks", position: 1 },
              linkedAt: "2026-10-01T00:00:00.000Z",
              updatedAt: "2026-10-01T00:00:00.000Z",
            },
          ],
        },
      ],
    });
    useGitStore.setState({
      ghAvailable: { "project-1": true },
      prData: {},
    });

    render(
      <GitReviewSidebar
        project={project}
        gitStatus={gitStatus}
        selectedFile={null}
        selectedStaged={false}
        threadId="main-thread"
        refreshKey={1}
        onSelectFile={() => undefined}
        onClose={() => undefined}
        onRefresh={() => undefined}
      />,
    );

    const toggle = screen.getByRole("button", { name: /Pull requests/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Queued #1")).toBeInTheDocument();
    fireEvent.click(toggle);

    expect(screen.getByText("Queued linked PR")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Actions for PR #201" })).toBeNull();
    fireEvent.contextMenu(screen.getByRole("button", { name: /Queued linked PR/ }), {
      clientX: 100,
      clientY: 160,
    });
    expect(
      await screen.findByRole("menuitem", { name: "Remove from merge queue" }),
    ).toBeInTheDocument();
  });
});
