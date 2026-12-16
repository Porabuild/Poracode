import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, Thread } from "@/shared/contracts";
import { useAppStore } from "@/renderer/state/appStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useSidebarUiStore } from "@/renderer/state/sidebarUiStore";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { isSidebarGroupCollapsed, type SidebarRow } from "./sidebarProjectRows";
import { SidebarThreadRow } from "./SidebarThreadRow";

const threadActions = vi.hoisted(() => ({
  archiveThreads: vi.fn<(threads: readonly Thread[]) => void>(),
  deleteThreadsAndOwnedWorktrees: vi.fn<(threads: readonly Thread[]) => void>(),
}));

vi.mock("@/renderer/actions/threadActions", () => threadActions);
vi.mock("./SidebarThreadGroup", () => ({ SidebarThreadGroup: () => null }));
vi.mock("./SidebarWorktreeGroup", () => ({ SidebarWorktreeGroup: () => null }));
vi.mock("./SortableThreadItem/SortableThreadItem", () => ({ SortableThreadItem: () => null }));

const project = {
  id: "project-1",
  name: "Poracode",
  location: { kind: "windows", path: "C:\\repo" },
  createdAt: "2026-08-21T00:00:00.000Z",
} satisfies Project;

function makeThread(id: string, overrides: Partial<Thread> = {}): Thread {
  return {
    id,
    projectId: project.id,
    title: id,
    agentKind: "codex",
    config: { model: "gpt-5.4" },
    status: "idle",
    attention: "none",
    canResumeWithConfig: false,
    archived: false,
    done: true,
    starred: false,
    createdAt: "2026-08-21T00:00:00.000Z",
    updatedAt: "2026-08-21T00:00:00.000Z",
    ...overrides,
  };
}

const DONE_KEY = "done:project-1";

const isDoneCollapsed = () =>
  isSidebarGroupCollapsed(useSidebarUiStore.getState().collapsedWorktrees, DONE_KEY);

function buildDoneRow(options?: {
  hasProtectedDoneThreads?: boolean;
  doneThreads?: Thread[];
  allThreads?: Thread[];
  collapsed?: boolean;
}) {
  const doneThreads = options?.doneThreads ?? [makeThread("done-1"), makeThread("done-2")];
  const row: Extract<SidebarRow, { kind: "section-label" }> = {
    kind: "section-label",
    key: "done-label",
    label: {
      id: "Done ({doneCount})",
      message: "Done ({doneCount})",
      values: { doneCount: doneThreads.length },
    },
    doneThreads,
    hasProtectedDoneThreads: options?.hasProtectedDoneThreads ?? false,
    collapseKey: DONE_KEY,
    collapsed: options?.collapsed ?? true,
    doneCount: doneThreads.length,
  };
  useAppStore.setState({ threads: options?.allThreads ?? doneThreads });
  return row;
}

function renderDoneRow(options?: Parameters<typeof buildDoneRow>[0]) {
  const utils = render(
    <SidebarThreadRow
      row={buildDoneRow(options)}
      project={project}
      editingThreadId={null}
      setEditingThreadId={() => undefined}
    />,
  );
  return {
    ...utils,
    rerenderRow: (next?: Parameters<typeof buildDoneRow>[0]) =>
      utils.rerender(
        <SidebarThreadRow
          row={buildDoneRow(next)}
          project={project}
          editingThreadId={null}
          setEditingThreadId={() => undefined}
        />,
      ),
  };
}

describe("SidebarThreadRow Done section toggle", () => {
  beforeEach(() => {
    useSidebarUiStore.setState({ collapsedWorktrees: {} });
    useSharedSettings.setState({ threadRemoveAction: "archive" });
  });

  it("shows the done label, badge, and chevron as non-interactive visuals under the full-row toggle", () => {
    const { container } = renderDoneRow();

    const toggle = screen.getByRole("button", { name: "Done (2)" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveClass("absolute", "inset-0");

    const label = screen.getByText("Done");
    expect(label).toHaveAttribute("aria-hidden", "true");
    expect(label).toHaveClass("pointer-events-none");

    const badge = screen.getByText("2");
    expect(badge).toHaveAttribute("aria-hidden", "true");
    expect(badge).toHaveClass("pointer-events-none");

    const chevron = container.querySelector("svg.lucide-chevron-down");
    expect(chevron).not.toBeNull();
    expect(chevron).toHaveAttribute("aria-hidden", "true");
    expect(chevron).toHaveClass("pointer-events-none");

    expect(screen.queryByText("Done (2)")).not.toBeInTheDocument();
  });

  it("reports an expanded section and keeps the remove action quietly accessible", () => {
    renderDoneRow({ collapsed: false });

    expect(screen.getByRole("button", { name: "Done (2)" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    const trigger = screen.getByRole("button", { name: "Archive done threads" });
    expect(trigger).toHaveClass("opacity-100", "pointer-events-auto");
    expect(trigger).not.toHaveClass("opacity-0");
  });

  it("opens and closes the section from its header", () => {
    renderDoneRow();
    const toggle = screen.getByRole("button", { name: "Done (2)" });

    fireEvent.click(toggle);
    expect(isDoneCollapsed()).toBe(false);

    fireEvent.click(toggle);
    expect(isDoneCollapsed()).toBe(true);
  });

  it("resets open confirmation state when removable done threads disappear", () => {
    const { rerenderRow } = renderDoneRow();
    const headerRow = screen.getByRole("button", { name: "Done (2)" }).parentElement;

    fireEvent.click(screen.getByRole("button", { name: "Archive done threads" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(headerRow).toHaveClass("bg-[var(--row-hover)]");

    rerenderRow({
      doneThreads: [],
      allThreads: [makeThread("protected-1")],
      hasProtectedDoneThreads: true,
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Done (0)" }).parentElement).not.toHaveClass(
      "bg-[var(--row-hover)]",
    );

    rerenderRow({
      doneThreads: [makeThread("done-3")],
      hasProtectedDoneThreads: false,
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("opens the archive confirmation without toggling the section", () => {
    renderDoneRow();

    fireEvent.click(screen.getByRole("button", { name: "Archive done threads" }));

    expect(screen.getByText("All threads in Done will be archived.")).toBeInTheDocument();
    expect(isDoneCollapsed()).toBe(true);
  });
});

describe("SidebarThreadRow Done section action", () => {
  beforeEach(() => {
    threadActions.archiveThreads.mockReset();
    threadActions.deleteThreadsAndOwnedWorktrees.mockReset();
    useSharedSettings.setState({ threadRemoveAction: "archive" });
  });

  it("confirms and archives every done thread", () => {
    renderDoneRow();

    const trigger = screen.getByRole("button", { name: "Archive done threads" });
    expect(trigger).toHaveClass(
      "opacity-0",
      "group-hover:opacity-100",
      "focus-visible:opacity-100",
    );
    fireEvent.click(trigger);
    expect(screen.getByText("All threads in Done will be archived.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("All threads in Done will be archived.")).not.toBeInTheDocument();
    expect(threadActions.archiveThreads).not.toHaveBeenCalled();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    expect(threadActions.archiveThreads).toHaveBeenCalledWith([
      expect.objectContaining({ id: "done-1" }),
      expect.objectContaining({ id: "done-2" }),
    ]);
    expect(threadActions.deleteThreadsAndOwnedWorktrees).not.toHaveBeenCalled();
  });

  it("confirms and permanently deletes every done thread", () => {
    useSharedSettings.setState({ threadRemoveAction: "delete" });
    renderDoneRow();

    fireEvent.click(screen.getByRole("button", { name: "Delete done threads" }));
    expect(
      screen.getByText("All threads in Done will be permanently deleted."),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(threadActions.deleteThreadsAndOwnedWorktrees).toHaveBeenCalledWith([
      expect.objectContaining({ id: "done-1" }),
      expect.objectContaining({ id: "done-2" }),
    ]);
    expect(threadActions.archiveThreads).not.toHaveBeenCalled();
  });

  it("removes a worktree owned only by one done thread", () => {
    useSharedSettings.setState({ threadRemoveAction: "delete" });
    const thread = makeThread("done-1", {
      worktreePath: "C:\\repo\\.poracode\\worktrees\\feature",
    });
    renderDoneRow({ doneThreads: [thread] });

    fireEvent.click(screen.getByRole("button", { name: "Delete done threads" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    expect(threadActions.deleteThreadsAndOwnedWorktrees).toHaveBeenCalledWith([thread]);
  });

  it("removes a worktree when every sibling is done", () => {
    useSharedSettings.setState({ threadRemoveAction: "delete" });
    const worktreePath = "C:\\repo\\.poracode\\worktrees\\feature";
    const threads = [
      makeThread("done-1", { worktreePath }),
      makeThread("done-2", { worktreePath }),
    ];
    renderDoneRow({ doneThreads: threads });

    fireEvent.click(screen.getByRole("button", { name: "Delete done threads" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    expect(threadActions.deleteThreadsAndOwnedWorktrees).toHaveBeenCalledWith(threads);
  });

  it("preserves a worktree that still has a retained sibling", () => {
    useSharedSettings.setState({ threadRemoveAction: "delete" });
    const worktreePath = "C:\\repo\\.poracode\\worktrees\\feature";
    const doneThread = makeThread("done-1", { worktreePath });
    const activeThread = makeThread("active-1", { worktreePath, done: false });
    renderDoneRow({ doneThreads: [doneThread], allThreads: [doneThread, activeThread] });

    fireEvent.click(screen.getByRole("button", { name: "Delete done threads" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    expect(threadActions.deleteThreadsAndOwnedWorktrees).toHaveBeenCalledWith([doneThread]);
  });

  it("uses one visible keyboard trigger and restores focus after Escape", async () => {
    renderDoneRow();

    const triggers = screen.getAllByRole("button", { name: "Archive done threads" });
    expect(triggers).toHaveLength(1);
    const trigger = triggers[0]!;
    act(() => trigger.focus());
    expect(trigger).toHaveFocus();
    fireEvent.keyDown(trigger, { key: "Enter", code: "Enter" });
    fireEvent.keyUp(trigger, { key: "Enter", code: "Enter" });

    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape", code: "Escape" });

    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await vi.waitFor(() => expect(trigger).toHaveFocus());
  });

  it("explains that experiment candidates remain outside the batch", () => {
    renderDoneRow({ hasProtectedDoneThreads: true });

    fireEvent.click(screen.getByRole("button", { name: "Archive done threads" }));
    expect(
      screen.getByText(
        "Experiment candidates will remain; all other threads in Done will be archived.",
      ),
    ).toBeInTheDocument();
  });

  it("hides the action when Done contains only protected experiment candidates", () => {
    renderDoneRow({ hasProtectedDoneThreads: true, doneThreads: [] });

    expect(screen.queryByRole("button", { name: "Archive done threads" })).not.toBeInTheDocument();
  });
});
