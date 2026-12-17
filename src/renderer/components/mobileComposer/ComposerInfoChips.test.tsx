// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useAppStore } from "@/renderer/state/appStore";
import { useComposerBubbleSlotStore } from "@/renderer/state/composerBubbleSlotStore";
import {
  resetThreadBackgroundTasksDockStore,
  useThreadBackgroundTasksDockStore,
} from "@/renderer/state/threadBackgroundTasksDockStore";
import { ComposerInfoChips } from "./ComposerInfoChips";

vi.mock("@/renderer/components/thread/ChatPane/parts/items/ActiveSubAgentTile", () => ({
  ActiveSubAgentTile: () => null,
  useActiveAgentKindCounts: () => ({ subagent: 0, crossagent: 0, workflow: 0 }),
}));

describe("ComposerInfoChips", () => {
  afterEach(() => {
    vi.useRealTimers();
    useAppStore.setState({ runtimeBackgroundTasksByThread: {} });
    resetThreadBackgroundTasksDockStore();
  });

  it("ignores finished-only background tasks and counts only active tasks in the compact chip", () => {
    useThreadBackgroundTasksDockStore.setState({
      finishedByThread: {
        "thread-1": [
          {
            id: "done-1:100",
            taskId: "done-1",
            kind: "command",
            description: "Finished build",
            startedAt: 100,
            finishedAt: 200,
            status: "completed",
          },
          {
            id: "done-2:150",
            taskId: "done-2",
            kind: "command",
            description: "Finished lint",
            startedAt: 120,
            finishedAt: 220,
            status: "stopped",
          },
        ],
      },
    });
    const { rerender } = render(
      <ComposerInfoChips
        threadId="thread-1"
        agentStatus={undefined}
        project={undefined}
        projectLocation={{ kind: "posix", path: "/repo" }}
        todoDockState={null}
        goalDockState={null}
        errorDockStates={[]}
        onGoalDockDismiss={() => undefined}
        onDismissError={() => undefined}
        hidden={false}
      />,
    );

    expect(screen.queryByRole("button", { name: "Background tasks" })).toBeNull();

    // Mixed active + finished: chip shows active count (1), and sheet omits finished rows and Older.
    useAppStore.setState({
      runtimeBackgroundTasksByThread: {
        "thread-1": [{ taskId: "live-1", kind: "command", description: "pnpm test" }],
      },
    });
    rerender(
      <ComposerInfoChips
        threadId="thread-1"
        agentStatus={undefined}
        project={undefined}
        projectLocation={{ kind: "posix", path: "/repo" }}
        todoDockState={null}
        goalDockState={null}
        errorDockStates={[]}
        onGoalDockDismiss={() => undefined}
        onDismissError={() => undefined}
        hidden={false}
      />,
    );

    const chip = screen.getByRole("button", { name: "Background tasks" });
    expect(chip).toHaveTextContent("1");
    fireEvent.click(chip);
    expect(screen.getByText("pnpm test")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Older/ })).toBeNull();
    expect(screen.queryByText("Finished build")).toBeNull();
  });

  it("opens live background tasks from a compact info chip", () => {
    useAppStore.setState({
      runtimeBackgroundTasksByThread: {
        "thread-1": [{ taskId: "task-1", kind: "command", description: "pnpm test" }],
      },
    });
    const { container } = render(
      <ComposerInfoChips
        threadId="thread-1"
        agentStatus={undefined}
        project={undefined}
        projectLocation={{ kind: "posix", path: "/repo" }}
        todoDockState={null}
        goalDockState={null}
        errorDockStates={[]}
        onGoalDockDismiss={() => undefined}
        onDismissError={() => undefined}
        hidden={false}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Background tasks" }));

    expect(container.querySelector(".m-chip-panel")).toHaveAttribute("data-open");
    expect(screen.getByText("pnpm test")).toBeInTheDocument();
  });

  it("keeps the chip for hidden tasks and restores them into its sheet", () => {
    useAppStore.setState({
      runtimeBackgroundTasksByThread: {
        "thread-1": [{ taskId: "task-1", kind: "command", description: "pnpm test" }],
      },
    });
    const { container } = render(
      <ComposerInfoChips
        threadId="thread-1"
        agentStatus={undefined}
        project={undefined}
        projectLocation={{ kind: "posix", path: "/repo" }}
        todoDockState={null}
        goalDockState={null}
        errorDockStates={[]}
        onGoalDockDismiss={() => undefined}
        onDismissError={() => undefined}
        hidden={false}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Background tasks" }));
    fireEvent.click(screen.getByRole("button", { name: "Close background tasks" }));

    expect(container.querySelector(".m-chip-panel")).not.toHaveAttribute("data-open");
    const chip = screen.getByRole("button", { name: "Background tasks" });
    expect(chip).toHaveTextContent("1");

    fireEvent.click(chip);

    expect(useThreadBackgroundTasksDockStore.getState().dismissedTasksKeyByThread).toEqual({});
    expect(container.querySelector(".m-chip-panel")).toHaveAttribute("data-open");
    expect(screen.getByText("pnpm test")).toBeInTheDocument();
  });

  it("publishes, hands off across thread switches, and clears the control bubble slot", () => {
    const { container, rerender, unmount } = render(
      <ComposerInfoChips
        threadId="thread-slot-1"
        agentStatus={undefined}
        project={undefined}
        projectLocation={{ kind: "posix", path: "/repo" }}
        todoDockState={null}
        goalDockState={null}
        errorDockStates={[]}
        onGoalDockDismiss={() => undefined}
        onDismissError={() => undefined}
        hidden={false}
      />,
    );

    const root = container.querySelector<HTMLElement>(".m-thread-chips");
    expect(root).not.toHaveAttribute("data-has-chips");
    const slot = container.querySelector<HTMLElement>('[data-composer-bubble-slot="control"]');
    expect(slot).not.toBeNull();
    expect(useComposerBubbleSlotStore.getState().control["thread-slot-1"]).toBe(slot);

    rerender(
      <ComposerInfoChips
        threadId="thread-slot-2"
        agentStatus={undefined}
        project={undefined}
        projectLocation={{ kind: "posix", path: "/repo" }}
        todoDockState={null}
        goalDockState={null}
        errorDockStates={[]}
        onGoalDockDismiss={() => undefined}
        onDismissError={() => undefined}
        hidden={false}
        trailing={<span>chip</span>}
      />,
    );

    expect(root).toHaveAttribute("data-has-chips", "true");
    expect(useComposerBubbleSlotStore.getState().control["thread-slot-1"]).toBeUndefined();
    expect(useComposerBubbleSlotStore.getState().control["thread-slot-2"]).toBe(slot);

    unmount();
    expect(useComposerBubbleSlotStore.getState().control["thread-slot-2"]).toBeUndefined();
  });

  it("renders the active goal icon and elapsed time inside the goal chip", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);

    render(
      <ComposerInfoChips
        threadId="thread-goal"
        agentStatus={undefined}
        project={undefined}
        projectLocation={{ kind: "posix", path: "/repo" }}
        todoDockState={null}
        goalDockState={{
          sourceItemId: "goal-1",
          itemState: "completed",
          status: "active",
          action: "set",
          objective: "Ship mobile polish",
          timeUsedSeconds: 7200,
          updatedAt: 1_000_000,
        }}
        errorDockStates={[]}
        onGoalDockDismiss={() => undefined}
        onDismissError={() => undefined}
        hidden={false}
      />,
    );

    const chip = screen.getByRole("button", { name: "Goal" });
    expect(chip).toHaveAttribute("data-chip", "goal");
    expect(chip.querySelector(".poracode-goal-active-icon")).not.toBeNull();
    expect(chip).toHaveTextContent("2h");
  });
});
