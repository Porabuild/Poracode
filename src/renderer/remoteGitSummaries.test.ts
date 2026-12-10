import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, within } from "@testing-library/react";
import { createElement, Fragment, type ReactNode } from "react";
import type { GitStatusResult, PrData, Project, Thread } from "@/shared/contracts";
import type { PoracodeBridge } from "@/shared/ipc";
import type { RemoteGitSummaries } from "@/shared/remote";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { syncRemoteGitSummaries } from "@/renderer/state/remoteServers/gitSummaries";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { GitBadge } from "@/renderer/views/MainView/parts/Sidebar/parts/GitBadge";
import { FileGroup } from "@/renderer/views/GitReviewOverlay/parts/GitReviewSidebar/parts/FileGroup";
import { installRemoteGitSummaryPublisher } from "./remoteGitSummaries";

vi.mock("@dnd-kit/react", () => ({
  useDraggable: () => undefined,
}));

vi.mock("@heroui/react", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  const { createElement: h, Fragment: F } = React;
  function Wrapper(props: { children?: ReactNode }) {
    return h(F, null, props.children);
  }
  const Tooltip = Object.assign(Wrapper, { Trigger: Wrapper, Content: Wrapper });
  const AlertDialog = {
    Backdrop: (props: { children?: ReactNode; isOpen?: boolean }) =>
      props.isOpen ? h(F, null, props.children) : null,
    Container: Wrapper,
    Dialog: Wrapper,
    Header: Wrapper,
    Heading: Wrapper,
    Body: Wrapper,
    Footer: Wrapper,
    Icon: () => null,
  };
  return {
    AlertDialog,
    Button: (props: { children?: ReactNode }) => h("button", { type: "button" }, props.children),
    Tooltip,
    toast: { danger: vi.fn<() => void>() },
  };
});

const thread = {
  id: "t1",
  projectId: "p1",
  worktreePath: "/repo-wt",
  worktreeBranch: "feature/test",
  archived: false,
} as Thread;

const basePr: PrData = {
  number: 42,
  state: "open",
  title: "Fix sidebar stats",
  url: "https://github.com/owner/repo/pull/42",
  baseBranch: "main",
  isDraft: false,
  updatedAt: "2026-12-10T00:00:00.000Z",
};

const project: Project = {
  id: "p1",
  name: "Repo",
  location: { kind: "posix", path: "/repo" },
  createdAt: "2026-12-10T00:00:00.000Z",
};

const remoteThread = {
  ...thread,
  remoteId: thread.id,
  remoteServerId: "desktop-1",
} as Thread;

function GitSurfaces() {
  const gitStatus = useGitStore((s) => s.worktreeStatuses["/repo-wt"]);
  return createElement(
    Fragment,
    null,
    createElement(GitBadge, {
      projectId: project.id,
      projectName: "feature/test",
      worktreePath: "/repo-wt",
    }),
    createElement(
      "div",
      { "data-testid": "right-panel" },
      createElement(FileGroup, {
        title: "Changes",
        count: gitStatus?.unstaged.length ?? 0,
        staged: false,
        files: gitStatus?.unstaged ?? [],
        project,
        selectedFile: null,
        onSelectFile: () => {},
        onRefresh: () => {},
        storeKey: "/repo-wt",
        isWorktree: true,
        worktreePath: "/repo-wt",
        worktreeBranch: "feature/test",
        scrollElement: null,
        scrollContentElement: null,
      }),
    ),
  );
}

function status(overrides: Partial<GitStatusResult> = {}): GitStatusResult {
  return {
    isRepo: true,
    branch: "feature/test",
    tracking: "origin/feature/test",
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

const measured = status({
  unstaged: [{ path: "src/changed.ts", status: "M", staged: false, insertions: 12, deletions: 4 }],
  totalInsertions: 12,
  totalDeletions: 4,
});

const unmeasured = status({
  detail: "summary",
  ahead: 3,
  behind: 1,
  unstaged: [{ path: "src/changed.ts", status: "M", staged: false, insertions: 0, deletions: 0 }],
});

const cleanSummary = status({ detail: "summary" });

const PUBLISH_DEBOUNCE_MS = 500;

describe("installRemoteGitSummaryPublisher", () => {
  const publish = vi.fn<PoracodeBridge["publishRemoteGitSummaries"]>();
  let uninstall: (() => void) | undefined;

  async function flushPublish(): Promise<void> {
    await vi.advanceTimersByTimeAsync(PUBLISH_DEBOUNCE_MS);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    publish.mockReset();
    publish.mockResolvedValue(undefined);
    Object.defineProperty(window, "poracode", {
      configurable: true,
      value: { platform: "darwin", publishRemoteGitSummaries: publish },
    });
    useSharedSettings.setState({ remoteAccessEnabled: true });
    useAppStore.setState({ projects: [], threads: [thread] });
    useGitStore.setState({ statuses: {}, worktreeStatuses: {}, prData: {} });
  });

  afterEach(() => {
    uninstall?.();
    uninstall = undefined;
    vi.useRealTimers();
    delete (window as { poracode?: unknown }).poracode;
  });

  it("skips a dirty summary thread whose totals are still unmeasured", async () => {
    useGitStore.setState({ worktreeStatuses: { "/repo-wt": unmeasured } });
    uninstall = installRemoteGitSummaryPublisher();
    await flushPublish();

    expect(publish).toHaveBeenCalled();
    expect(publish.mock.calls.at(-1)?.[0].summaries["t1"]).toBeUndefined();
  });

  it("preserves published totals while metadata updates for an unmeasured summary", async () => {
    useGitStore.setState({
      worktreeStatuses: { "/repo-wt": measured },
      prData: { "/repo-wt": null },
    });
    uninstall = installRemoteGitSummaryPublisher();
    await flushPublish();
    expect(publish.mock.calls.at(-1)?.[0].summaries["t1"]).toMatchObject({
      totalInsertions: 12,
      totalDeletions: 4,
    });

    useGitStore.setState({
      worktreeStatuses: { "/repo-wt": unmeasured },
      prData: { "/repo-wt": basePr },
    });
    await flushPublish();

    expect(publish.mock.calls.at(-1)?.[0].summaries["t1"]).toEqual({
      isRepo: true,
      branch: "feature/test",
      totalInsertions: 12,
      totalDeletions: 4,
      ahead: 3,
      behind: 1,
      pr: {
        number: 42,
        state: "open",
        title: "Fix sidebar stats",
        url: "https://github.com/owner/repo/pull/42",
        isDraft: false,
      },
    });
  });

  it("publishes 0/0 when the thread becomes genuinely clean", async () => {
    useGitStore.setState({ worktreeStatuses: { "/repo-wt": measured } });
    uninstall = installRemoteGitSummaryPublisher();
    await flushPublish();
    expect(publish.mock.calls.at(-1)?.[0].summaries["t1"]).toMatchObject({
      totalInsertions: 12,
      totalDeletions: 4,
    });

    useGitStore.setState({ worktreeStatuses: { "/repo-wt": cleanSummary } });
    await flushPublish();

    expect(publish.mock.calls.at(-1)?.[0].summaries["t1"]).toMatchObject({
      totalInsertions: 0,
      totalDeletions: 0,
    });
  });

  it("resets cached published totals when remote access is toggled off and back on", async () => {
    useGitStore.setState({ worktreeStatuses: { "/repo-wt": measured } });
    uninstall = installRemoteGitSummaryPublisher();
    await flushPublish();
    expect(publish).toHaveBeenCalledTimes(1);

    // Back on without any status change: the cleared dedupe key republishes the
    // measured summary instead of considering it already delivered.
    useSharedSettings.setState({ remoteAccessEnabled: false });
    useSharedSettings.setState({ remoteAccessEnabled: true });
    await flushPublish();
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls.at(-1)?.[0].summaries["t1"]).toMatchObject({
      totalInsertions: 12,
      totalDeletions: 4,
    });

    // A poll that lands while remote access is off must not seed from the
    // pre-toggle totals: with no prior summary the unmeasured thread is skipped.
    useSharedSettings.setState({ remoteAccessEnabled: false });
    useGitStore.setState({ worktreeStatuses: { "/repo-wt": unmeasured } });
    useSharedSettings.setState({ remoteAccessEnabled: true });
    await flushPublish();
    expect(publish).toHaveBeenCalledTimes(3);
    expect(publish.mock.calls.at(-1)?.[0].summaries).toEqual({});
  });

  it("keeps sidebar and right-panel diff stats stable through an unmeasured host summary", async () => {
    const clientStatus = status({
      unstaged: [
        { path: "src/huge.ts", status: "M", staged: false, insertions: 20000, deletions: 2000 },
        { path: "src/rest.ts", status: "M", staged: false, insertions: 570, deletions: 176 },
      ],
      totalInsertions: 20570,
      totalDeletions: 2176,
    });
    const hostSummary = status({
      detail: "summary",
      ahead: 1,
      unstaged: [
        { path: "src/huge.ts", status: "M", staged: false, insertions: 0, deletions: 0 },
        { path: "src/rest.ts", status: "M", staged: false, insertions: 0, deletions: 0 },
      ],
    });
    const hostFull = status({
      ahead: 1,
      unstaged: [
        { path: "src/huge.ts", status: "M", staged: false, insertions: 20005, deletions: 2004 },
        { path: "src/rest.ts", status: "M", staged: false, insertions: 575, deletions: 176 },
      ],
      totalInsertions: 20580,
      totalDeletions: 2180,
    });

    useAppStore.setState({ projects: [project], threads: [remoteThread] });
    useGitStore.setState({
      statuses: {},
      worktreeStatuses: { "/repo-wt": clientStatus },
      prData: { "/repo-wt": basePr },
    });

    render(createElement(GitSurfaces));
    // Both surfaces read the client store: the sidebar badge and the
    // right-panel group header each show the aggregate.
    const expectBothSurfaces = (insertions: string, deletions: string) => {
      const surfaces = [
        screen.getByRole("button", { name: "Git status for feature/test: Open" }),
        screen.getByTestId("right-panel"),
      ];
      for (const surface of surfaces) {
        expect(within(surface).getByText(insertions)).toBeInTheDocument();
        expect(within(surface).getByText(deletions)).toBeInTheDocument();
      }
    };
    expectBothSurfaces("+20570", "-2176");

    uninstall = installRemoteGitSummaryPublisher();
    await flushPublish();
    // The measured publish seeds the publisher's last-known totals.
    expect(publish.mock.calls.at(-1)?.[0].summaries["t1"]).toMatchObject({
      totalInsertions: 20570,
      totalDeletions: 2176,
    });

    let unmeasuredSummaries: RemoteGitSummaries = {};
    await act(async () => {
      const client = useGitStore.getState().worktreeStatuses["/repo-wt"]!;
      useGitStore.setState({ worktreeStatuses: { "/repo-wt": hostSummary } });
      await vi.advanceTimersByTimeAsync(PUBLISH_DEBOUNCE_MS);
      unmeasuredSummaries = publish.mock.calls.at(-1)?.[0].summaries ?? {};
      useGitStore.setState({ worktreeStatuses: { "/repo-wt": client } });
      syncRemoteGitSummaries("desktop-1", unmeasuredSummaries);
    });

    // The host broadcast kept its prior totals, so neither surface flickers.
    expect(unmeasuredSummaries["t1"]).toMatchObject({
      totalInsertions: 20570,
      totalDeletions: 2176,
      ahead: 1,
    });
    expectBothSurfaces("+20570", "-2176");

    await act(async () => {
      const client = useGitStore.getState().worktreeStatuses["/repo-wt"]!;
      useGitStore.setState({ worktreeStatuses: { "/repo-wt": hostFull } });
      await vi.advanceTimersByTimeAsync(PUBLISH_DEBOUNCE_MS);
      const summaries = publish.mock.calls.at(-1)?.[0].summaries ?? {};
      useGitStore.setState({ worktreeStatuses: { "/repo-wt": client } });
      syncRemoteGitSummaries("desktop-1", summaries);
    });

    const badge = screen.getByRole("button", { name: "Git status for feature/test: Open" });
    expect(within(badge).getByText("+20580")).toBeInTheDocument();
    expect(within(badge).getByText("-2180")).toBeInTheDocument();
  });
});
