import { act, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Thread } from "@/shared/contracts";
import { buildPaneLayoutFromLegacy, type PaneLayout } from "@/shared/paneLayout";
import { AppDndProvider } from "@/renderer/dnd";
import { useAppStore } from "@/renderer/state/appStore";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";

vi.mock("./parts/ThreadPane", () => ({
  ThreadPane: (props: { threadId: string }) => <div data-stub-pane={props.threadId} />,
}));
vi.mock("./parts/DraftPane", () => ({
  DraftPane: (props: { paneId: string }) => <div data-stub-pane={props.paneId} />,
}));
vi.mock("./parts/ThreadWindowPlaceholder", () => ({
  ThreadWindowPlaceholder: (props: { threadId: string }) => <div data-stub-pane={props.threadId} />,
}));
vi.mock("@/renderer/components/thread/LiveStreamCapacityAlert", () => ({
  LiveStreamCapacityAlert: () => null,
}));
vi.mock("@/renderer/views/HomeView", () => ({
  HomeView: () => <div className="poracode-reclaimed-page-top">Home stub</div>,
}));
vi.mock("@/renderer/views/MainView/parts/BrowserRemoteConnectionGate", () => ({
  BrowserRemoteConnectionGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/renderer/views/SchedulesView/SchedulesView", () => ({
  SchedulesView: () => <div>Schedules stub</div>,
}));
vi.mock("@/renderer/views/PullRequestsView/PullRequestsView", () => ({
  PullRequestsView: () => <div>PullRequests stub</div>,
}));

import { AppContent } from "./AppContent";

function makeThread(id: string, group?: { id: string; name: string }): Thread {
  return {
    id,
    projectId: "project-1",
    title: `Thread ${id}`,
    agentKind: "codex",
    config: { model: "gpt-5.4" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    ...(group ? { groupId: group.id, groupName: group.name } : {}),
    archived: false,
    done: false,
    starred: false,
    createdAt: "2026-03-21T10:00:00.000Z",
    updatedAt: "2026-03-21T10:00:00.000Z",
  };
}

function renderContent() {
  return render(
    <AppDndProvider
      onSidebarSortEnd={() => undefined}
      onPaneDrop={() => undefined}
      onMainPanelDrop={() => undefined}
      onPanelDockDrop={() => undefined}
      paneLayout={buildPaneLayoutFromLegacy(["t-left"])}
    >
      <AppContent />
    </AppDndProvider>,
  );
}

describe("AppContent top-row and window-controls wiring", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 1200,
      height: 800,
      left: 0,
      top: 0,
      right: 1200,
      bottom: 800,
      x: 0,
      y: 0,
      toJSON: () => {},
    } as DOMRect);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    act(() => {
      useAppStore.setState({ view: { kind: "home" }, threads: [], projects: [] });
    });
  });

  it("marks top-row panes and top-right chrome owner, and moves chrome flags to the group header when active", () => {
    const paneLayout: PaneLayout = {
      kind: "split",
      axis: "vertical",
      children: [
        { kind: "leaf", paneId: "t-left" },
        {
          kind: "split",
          axis: "horizontal",
          children: [
            { kind: "leaf", paneId: "t-top-right" },
            { kind: "leaf", paneId: "t-bottom-right" },
          ],
        },
      ],
    };

    act(() => {
      useAppStore.setState({
        threads: [makeThread("t-left"), makeThread("t-top-right"), makeThread("t-bottom-right")],
        view: {
          kind: "thread",
          panes: ["t-left", "t-top-right", "t-bottom-right"],
          paneLayout,
        },
      });
    });

    const { container } = renderContent();

    const slot = (id: string) =>
      container.querySelector(`[data-stub-pane="${id}"]`)?.parentElement ?? null;

    expect(slot("t-left")).toHaveAttribute("data-pane-top-row", "true");
    expect(slot("t-left")).not.toHaveAttribute("data-pane-top-right");
    expect(slot("t-top-right")).toHaveAttribute("data-pane-top-row", "true");
    expect(slot("t-top-right")).toHaveAttribute("data-pane-top-right", "true");
    expect(slot("t-bottom-right")).not.toHaveAttribute("data-pane-top-row");
    expect(slot("t-bottom-right")).not.toHaveAttribute("data-pane-top-right");

    // When a group header owns the top strip, individual panes clear their top flags.
    act(() => {
      useAppStore.setState({
        threads: [
          makeThread("t-left", { id: "g-1", name: "Group A" }),
          makeThread("t-top-right", { id: "g-1", name: "Group A" }),
        ],
        view: {
          kind: "thread",
          panes: ["t-left", "t-top-right"],
          paneLayout: buildPaneLayoutFromLegacy(["t-left", "t-top-right"]),
          activeGroupId: "g-1",
        },
      });
    });

    expect(slot("t-left")).not.toHaveAttribute("data-pane-top-row");
    expect(slot("t-top-right")).not.toHaveAttribute("data-pane-top-right");
    const groupBar = screen.getByText("Group A").parentElement;
    expect(groupBar?.className).toContain("poracode-top-row-drag");
    expect(groupBar?.className).toContain("poracode-right-window-controls-pad");
    expect(screen.getByRole("button", { name: "Close group" }).className).toContain(
      "poracode-overlay-header__controls",
    );
  });

  it("renders a reclaimed top drag spacer for Schedules and Pull requests pages", async () => {
    act(() => {
      useAppStore.setState({ view: { kind: "schedules" } });
    });
    const { container } = renderContent();
    expect(await screen.findByText("Schedules stub")).toBeInTheDocument();
    expect(container.querySelector(".poracode-reclaimed-page-drag-spacer")).not.toBeNull();

    act(() => {
      useAppStore.setState({ view: { kind: "pullRequests" } });
    });
    expect(await screen.findByText("PullRequests stub")).toBeInTheDocument();
    expect(container.querySelector(".poracode-reclaimed-page-drag-spacer")).not.toBeNull();
  });
});
