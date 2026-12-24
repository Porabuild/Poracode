import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GitStatusResult, Project } from "@/shared/contracts";

const bridgeMock = vi.hoisted(() => ({
  getGitStatus: vi.fn<() => Promise<GitStatusResult>>(),
}));
const layout = vi.hoisted(() => ({ compact: false }));

vi.mock("@/renderer/adaptiveLayout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/adaptiveLayout")>()),
  useCompactLayout: () => layout.compact,
}));

vi.mock("@/renderer/bridge", () => ({ readBridge: () => bridgeMock }));

vi.mock("@/renderer/state/gitRefresh", () => ({
  refreshGitProject: vi.fn<() => void>(),
  refreshSinglePr: vi.fn<() => void>(),
}));

vi.mock("@/renderer/state/sharedSettingsStore", () => {
  const settings = { threadRemoveAction: "archive" } as const;
  return {
    useSharedSettings: Object.assign(
      (selector: (state: typeof settings) => unknown) => selector(settings),
      { getState: () => settings, subscribe: () => () => {} },
    ),
  };
});

vi.mock("@/renderer/components/common", () => ({ BranchSelector: () => null }));

vi.mock("@/renderer/views/MainView/parts/AppShell/AppShell", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  return { SidebarContext: React.createContext(null) };
});

vi.mock("./GitReviewSidebar/GitReviewSidebar", () => ({
  GitReviewSidebar: (props: {
    renderBranchRow?: (controls: { sync: ReactNode; worktreeActions: [] }) => ReactNode;
  }) => (
    <div data-testid="git-review-sidebar">
      {props.renderBranchRow?.({ sync: <span>sync-slot</span>, worktreeActions: [] })}
    </div>
  ),
}));
vi.mock("./GitReviewSidebar/parts/PanelMenu", () => ({
  PanelMenu: (props: {
    label: string;
    groups: { id: string; label: string; onAction: () => void }[][];
  }) => (
    <div aria-label={props.label} role="menu">
      {props.groups.flat().map((action) => (
        <button key={action.id} type="button" role="menuitem" onClick={action.onAction}>
          {action.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("./GitReviewTouchMenus", () => ({
  GitReviewTouchMenus: (props: { children: ReactNode }) => (
    <div data-testid="git-touch-menus">{props.children}</div>
  ),
}));
vi.mock("@/renderer/components/layout/MobilePageHeaderActions", () => ({
  MobilePageHeaderActions: (props: { children: ReactNode }) => <>{props.children}</>,
}));
vi.mock("./initGitRepository", () => ({
  addGitRemote: vi.fn<() => void>(),
  initGitRepository: vi.fn<() => void>(),
}));

vi.mock("@heroui/react", () => {
  const Button = (props: { "aria-label"?: string; children: ReactNode; onPress?: () => void }) => (
    <button type="button" aria-label={props["aria-label"]} onClick={props.onPress}>
      {props.children}
    </button>
  );
  const Tooltip = (props: { children: ReactNode }) => <>{props.children}</>;
  Tooltip.Trigger = (props: { children: ReactNode }) => <>{props.children}</>;
  Tooltip.Content = (props: { children: ReactNode }) => <>{props.children}</>;
  return { Button, Tooltip, toast: { danger: vi.fn<() => void>() } };
});

import { useGitStore } from "@/renderer/state/gitStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { GitReviewPanel } from "./GitReviewPanel";

const cleanStatus: GitStatusResult = {
  isRepo: true,
  branch: "main",
  tracking: "origin/main",
  hasRemote: true,
  remoteInfo: null,
  ahead: 0,
  behind: 0,
  staged: [],
  unstaged: [],
  totalInsertions: 0,
  totalDeletions: 0,
  detail: "full",
};

describe("GitReviewPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    layout.compact = false;
    useGitStore.setState({
      statuses: {},
      worktreeStatuses: {},
      ghAvailable: {},
      prData: {},
      worktreeSourceInfo: {},
    });
    usePanelStore.setState({
      rightPanelTab: "git",
      gitOverlayOpen: false,
      rightPanelSplit: null,
      mobileUtilityPage: null,
    });
  });

  it("refreshes an existing full status when the panel opens", async () => {
    const project: Project = {
      id: "remote-project",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: {
        kind: "posix",
        path: "/Users/test/work/lightcode",
        remoteServerId: "remote-desktop",
      },
    };
    const currentStatus: GitStatusResult = {
      ...cleanStatus,
      unstaged: [
        {
          path: "README.md",
          status: "M",
          staged: false,
          insertions: 2,
          deletions: 0,
        },
      ],
      totalInsertions: 2,
    };
    useGitStore.getState().setStatus(project.id, cleanStatus);
    bridgeMock.getGitStatus.mockResolvedValue(currentStatus);

    render(
      <GitReviewPanel
        project={project}
        onClose={() => undefined}
        onExpandToOverlay={() => undefined}
      />,
    );

    await waitFor(() => {
      expect(bridgeMock.getGitStatus).toHaveBeenCalledWith({
        projectLocation: project.location,
      });
      expect(useGitStore.getState().statuses[project.id]).toEqual(currentStatus);
    });
  });

  it("uses compact header actions and touch rows without the panel toolbar", () => {
    const project: Project = {
      id: "mobile-project",
      name: "Poracode",
      createdAt: new Date().toISOString(),
      location: { kind: "posix", path: "/repo" },
    };
    useGitStore.getState().setStatus(project.id, cleanStatus);
    bridgeMock.getGitStatus.mockResolvedValue(cleanStatus);

    render(
      <GitReviewPanel
        project={project}
        onClose={() => undefined}
        onExpandToOverlay={() => undefined}
        hideHeader
        hideToolbar
        touchMode
        compactHeaderActions
      />,
    );

    expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
    expect(screen.getByTestId("git-touch-menus")).toContainElement(
      screen.getByTestId("git-review-sidebar"),
    );
    expect(screen.queryByText("main")).not.toBeInTheDocument();
  });

  it("keeps the branch, its sync state and the panel actions in one row", async () => {
    const project: Project = {
      id: "project",
      name: "Repo",
      createdAt: "2026-12-01T00:00:00.000Z",
      location: { kind: "posix", path: "/repo" },
    };
    const onRemove = vi.fn<() => void>();
    bridgeMock.getGitStatus.mockResolvedValue(cleanStatus);
    useGitStore.getState().setWorktreeStatus("/repo-wt", cleanStatus);
    render(
      <GitReviewPanel
        project={project}
        locationOverride={{ kind: "posix", path: "/repo-wt" }}
        statusKey="/repo-wt"
        worktreePath="/repo-wt"
        onRemove={onRemove}
        onClose={() => undefined}
        onExpandToOverlay={() => undefined}
      />,
    );

    expect(screen.getAllByText("main").length).toBeGreaterThan(0);
    expect(screen.getByText("sync-slot")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Wrap lines" }));
    expect(screen.getByRole("menuitem", { name: "No wrap" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Archive" }));
    expect(onRemove).toHaveBeenCalledOnce();
    expect(screen.getByRole("menuitem", { name: "Refresh" })).toBeInTheDocument();
    await waitFor(() => expect(bridgeMock.getGitStatus).toHaveBeenCalled());
  });

  it("hydrates visible compact Changes independently of stale desktop docks and utility navigation", async () => {
    layout.compact = true;
    const project: Project = {
      id: "compact-project",
      name: "Repo",
      location: { kind: "posix", path: "/repo" },
      createdAt: "2026-11-12T00:00:00.000Z",
    };
    usePanelStore.setState({
      mobileUtilityPage: "workspace",
      rightPanelTab: "files",
      rightPanelSplit: { tab: "git", placement: "bottom" },
      bottomPanelDocks: { left: "git", right: null },
    });
    useGitStore.getState().setStatus(project.id, { ...cleanStatus, detail: "summary" });
    bridgeMock.getGitStatus.mockResolvedValue(cleanStatus);
    render(
      <GitReviewPanel
        project={project}
        onClose={() => {}}
        onExpandToOverlay={() => {}}
        touchMode
      />,
    );
    expect(bridgeMock.getGitStatus).not.toHaveBeenCalled();

    act(() => {
      usePanelStore.getState().setRightPanelTab("git");
    });
    await waitFor(() => expect(useGitStore.getState().statuses[project.id]?.detail).toBe("full"));
    expect(bridgeMock.getGitStatus).toHaveBeenCalledTimes(1);
    act(() => {
      usePanelStore.getState().openMobileUtilityPage("settings");
    });
    act(() => {
      useGitStore.getState().setStatus(project.id, { ...cleanStatus, detail: "summary" });
    });
    expect(bridgeMock.getGitStatus).toHaveBeenCalledTimes(1);

    act(() => {
      usePanelStore.getState().openMobileUtilityPage("workspace");
    });
    await waitFor(() => expect(bridgeMock.getGitStatus).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(useGitStore.getState().statuses[project.id]?.detail).toBe("full"));
  });

  it.each([false, true])(
    "hydrates the same worktree again when its mounted panel is revealed, touch=%s",
    async (touchMode) => {
      const project: Project = {
        id: "project",
        name: "Repo",
        location: { kind: "posix", path: "/repo" },
        createdAt: "2026-11-12T00:00:00.000Z",
      };
      const worktreeLocation = { kind: "posix" as const, path: "/repo-wt" };
      bridgeMock.getGitStatus.mockResolvedValue(cleanStatus);
      useGitStore.getState().setWorktreeStatus("/repo-wt", { ...cleanStatus, detail: "summary" });
      render(
        <GitReviewPanel
          project={project}
          locationOverride={worktreeLocation}
          statusKey="/repo-wt"
          worktreePath="/repo-wt"
          touchMode={touchMode}
          onClose={() => {}}
          onExpandToOverlay={() => {}}
        />,
      );
      await waitFor(() =>
        expect(useGitStore.getState().worktreeStatuses["/repo-wt"]?.detail).toBe("full"),
      );
      act(() => {
        usePanelStore.setState({ rightPanelTab: "files" });
      });
      act(() => {
        useGitStore.getState().setWorktreeStatus("/repo-wt", { ...cleanStatus, detail: "summary" });
      });
      expect(bridgeMock.getGitStatus).toHaveBeenCalledTimes(1);

      act(() => {
        usePanelStore.setState({ rightPanelTab: "git" });
      });

      await waitFor(() => expect(bridgeMock.getGitStatus).toHaveBeenCalledTimes(2));
      expect(bridgeMock.getGitStatus).toHaveBeenLastCalledWith({
        projectLocation: worktreeLocation,
      });
      await waitFor(() =>
        expect(useGitStore.getState().worktreeStatuses["/repo-wt"]?.detail).toBe("full"),
      );
      expect(useGitStore.getState().statuses[project.id]).toBeUndefined();
    },
  );
});
