import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";

const { discardExperimentMock, deleteThreadsAndOwnedWorktreesMock } = vi.hoisted(() => ({
  discardExperimentMock: vi.fn<(experimentId: string) => Promise<boolean>>(async () => true),
  deleteThreadsAndOwnedWorktreesMock: vi.fn<(threads: readonly Thread[]) => void>(),
}));
const layoutMock = vi.hoisted(() => ({ compact: false }));

vi.mock("@/renderer/adaptiveLayout", () => ({
  useCompactLayout: () => layoutMock.compact,
}));

vi.mock("@/renderer/actions/experimentActions", () => ({
  discardExperiment: discardExperimentMock,
}));
vi.mock("@/renderer/actions/threadActions", () => ({
  archiveThreads: vi.fn<(threads: readonly Thread[]) => void>(),
  deleteThreadsAndOwnedWorktrees: deleteThreadsAndOwnedWorktreesMock,
  markThreadDone: vi.fn<(id: string) => void>(),
}));
vi.mock("@/renderer/utils/shellUtils", () => ({
  closeThreads: vi.fn<(ids: string[]) => Promise<void>>(async () => undefined),
}));
vi.mock("@/renderer/analytics/productAnalytics", () => ({
  captureProductEvent: vi.fn<(name: string) => void>(),
}));
const groupIntentsMock = vi.hoisted(() => vi.fn<(assignments: unknown) => void>());
vi.mock("@/renderer/state/managedRootCatalog/rootCatalogIntents", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/renderer/state/managedRootCatalog/rootCatalogIntents")
  >()),
  dispatchThreadGroupIntents: groupIntentsMock,
}));

vi.mock("./SyncBadge", () => ({
  SyncBadge: (props: { projectId: string }) => (
    <span data-testid="project-sync-badge">{props.projectId}</span>
  ),
}));

import { useAppStore } from "@/renderer/state/appStore";
import { useExperimentStore } from "@/renderer/state/experimentStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useSidebarUiStore } from "@/renderer/state/sidebarUiStore";
import { SidebarThreadGroup } from "./SidebarThreadGroup";

const NOW = "2026-07-15T00:00:00.000Z";

function makeThread(id: string): Thread {
  return {
    id,
    projectId: "project-1",
    title: id,
    agentKind: "claude",
    config: { model: "opus" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: false,
    starred: false,
    groupId: "exp-1",
    groupName: "refine docs",
    createdAt: NOW,
    updatedAt: NOW,
  };
}

const project: Project = {
  id: "project-1",
  name: "Poracode",
  location: { kind: "windows", path: "C:\\repo" },
  createdAt: NOW,
};

describe("SidebarThreadGroup — experiment header", () => {
  beforeEach(() => {
    layoutMock.compact = false;
    discardExperimentMock.mockClear();
    deleteThreadsAndOwnedWorktreesMock.mockClear();
    groupIntentsMock.mockClear();
    useSharedSettings.setState({ threadRemoveAction: "archive" });
    const threads = [makeThread("t-1"), makeThread("t-2")];
    useAppStore.setState({ threads });
    useExperimentStore.setState({
      experiments: {
        "exp-1": {
          id: "exp-1",
          projectId: "project-1",
          title: "refine docs",
          prompt: "refine docs",
          baseBranch: "master",
          baseCommit: "a".repeat(40),
          status: "running",
          createdAt: NOW,
          updatedAt: NOW,
          candidates: threads.map((thread, index) => ({
            threadId: thread.id,
            agentKind: "claude",
            worktreeBranch: `poracode/experiment-${index}`,
            worktreeOwnerToken: `exp-1:${thread.id}`,
            worktreeState: "owned" as const,
          })),
        },
      },
    });
  });

  function renderGroup() {
    return render(
      <SidebarThreadGroup
        entry={{
          kind: "thread-group",
          group: {
            kind: "default",
            groupId: "exp-1",
            groupName: "refine docs",
            threads: useAppStore.getState().threads,
          },
        }}
        project={project}
        editingThreadId={null}
        setEditingThreadId={() => undefined}
      />,
    );
  }

  it("discard control opens the confirm dialog and confirming discards the experiment", async () => {
    renderGroup();

    fireEvent.click(screen.getByRole("button", { name: "Discard refine docs" }));
    expect(await screen.findByText("Discard experiment?")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Discard experiment" }));
    });
    expect(discardExperimentMock).toHaveBeenCalledWith("exp-1");
  });

  it("row click toggles collapse instead of opening the board", () => {
    renderGroup();
    expect(useSidebarUiStore.getState().collapsedWorktrees["group:exp-1"]).toBeUndefined();
    fireEvent.click(screen.getByText("refine docs"));
    expect(useSidebarUiStore.getState().collapsedWorktrees["group:exp-1"]).toBe(true);
  });

  it("shows project sync state on a flat-list group header", () => {
    useExperimentStore.setState({ experiments: {} });

    render(
      <SidebarThreadGroup
        entry={{
          kind: "thread-group",
          group: {
            kind: "default",
            groupId: "group-1",
            groupName: "Continue in Other Provider",
            threads: useAppStore.getState().threads,
          },
        }}
        project={project}
        editingThreadId={null}
        setEditingThreadId={() => undefined}
        projectTag={<span>{project.name}</span>}
      />,
    );

    expect(screen.getByTestId("project-sync-badge")).toHaveTextContent(project.id);
  });

  it("routes a group rename through the managed-root per-member set-group intents", () => {
    groupIntentsMock.mockClear();
    useExperimentStore.setState({ experiments: {} });
    const threads = [
      { ...makeThread("t-1"), groupId: "group-1", groupName: "Old" },
      { ...makeThread("t-2"), groupId: "group-1", groupName: "Old" },
    ];
    useAppStore.setState({ threads });

    render(
      <SidebarThreadGroup
        entry={{
          kind: "thread-group",
          group: { kind: "default", groupId: "group-1", groupName: "Old", threads },
        }}
        project={project}
        editingThreadId={"group:group-1"}
        setEditingThreadId={() => undefined}
      />,
    );

    const input = screen.getByRole("textbox", { name: "Rename Group" });
    fireEvent.change(input, { target: { value: "New Name" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(groupIntentsMock).toHaveBeenCalledWith([
      { threadId: "t-1", groupId: "group-1", groupName: "New Name" },
      { threadId: "t-2", groupId: "group-1", groupName: "New Name" },
    ]);
  });

  it("hides desktop group actions in compact layouts", () => {
    layoutMock.compact = true;
    useExperimentStore.setState({ experiments: {} });

    render(
      <SidebarThreadGroup
        entry={{
          kind: "thread-group",
          group: {
            kind: "default",
            groupId: "group-1",
            groupName: "Continue in Other Provider",
            threads: useAppStore.getState().threads,
          },
        }}
        project={project}
        editingThreadId={null}
        setEditingThreadId={() => undefined}
        projectTag={<span>{project.name}</span>}
      />,
    );

    expect(screen.queryByTestId("project-sync-badge")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open all in group" })).not.toBeInTheDocument();
    expect(screen.getByText("Continue in Other Provider").closest("button")).toHaveClass(
      "poracode-sidebar-touch-row",
    );
  });

  it("confirms before deleting a non-experiment thread group and removes owned worktrees without clearing group intents", async () => {
    useExperimentStore.setState({ experiments: {} });
    useSharedSettings.setState({ threadRemoveAction: "delete" });
    const threads = [
      {
        ...makeThread("t-1"),
        groupId: "group-1",
        groupName: "Continue in Other Provider",
        worktreePath: "C:\\repo\\wt-1",
      },
      {
        ...makeThread("t-2"),
        groupId: "group-1",
        groupName: "Continue in Other Provider",
        worktreePath: "C:\\repo\\wt-2",
      },
    ];
    useAppStore.setState({ projects: [project], threads });

    render(
      <SidebarThreadGroup
        entry={{
          kind: "thread-group",
          group: {
            kind: "default",
            groupId: "group-1",
            groupName: "Continue in Other Provider",
            threads,
          },
        }}
        project={project}
        editingThreadId={null}
        setEditingThreadId={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Delete Continue in Other Provider" }));
    expect(await screen.findByText("Delete thread group?")).toBeInTheDocument();
    expect(
      screen.getByText("All threads and their worktrees will be permanently deleted."),
    ).toBeInTheDocument();
    expect(deleteThreadsAndOwnedWorktreesMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(deleteThreadsAndOwnedWorktreesMock).not.toHaveBeenCalled();
    expect(groupIntentsMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Delete Continue in Other Provider" }));
    expect(await screen.findByText("Delete thread group?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    expect(deleteThreadsAndOwnedWorktreesMock).toHaveBeenCalledWith(threads);
    expect(groupIntentsMock).not.toHaveBeenCalled();
  });
});
