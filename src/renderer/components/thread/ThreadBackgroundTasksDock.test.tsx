import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BackgroundTask } from "@/shared/contracts";
import { AppProvider } from "@/renderer/components/ui/provider";
import { useAppStore } from "@/renderer/state/appStore";
import {
  resetThreadBackgroundTasksDockStore,
  useThreadBackgroundTasksDockStore,
  type FinishedBackgroundTask,
} from "@/renderer/state/threadBackgroundTasksDockStore";
import { ThreadBackgroundTasksDock } from "./ThreadBackgroundTasksDock";

type SessionActionRequest = {
  threadId: string;
  actionId: string;
  payload: Record<string, string>;
};

const { invoke } = vi.hoisted(() => ({
  invoke: vi.fn<(request: SessionActionRequest) => Promise<Record<string, unknown>>>(),
}));
vi.mock("@/renderer/bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/bridge")>()),
  readBridge: () => ({ invokeThreadSessionAction: invoke }),
  isRemoteSession: () => false,
}));

const STOP_ACTION_ID = "stop.v1";
const OUTPUT_ACTION_ID = "output.v1";
const pendingTask: BackgroundTask = {
  taskId: "server",
  kind: "command",
  category: "command",
  description: "Pending task",
  startedAt: 1_000,
  stopAction: { id: STOP_ACTION_ID, payload: { runKey: "one" } },
  outputAction: { id: OUTPUT_ACTION_ID, payload: { runKey: "one" } },
};

const dock = (threadId: string) => (
  <AppProvider>
    <ThreadBackgroundTasksDock threadId={threadId} placement="composer" />
  </AppProvider>
);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeFinishedTask(
  index: number,
  overrides: Partial<FinishedBackgroundTask> = {},
): FinishedBackgroundTask {
  return {
    id: `fin-${index}:1000`,
    taskId: `fin-${index}`,
    kind: "command",
    category: "command",
    description: `Finished task ${index}`,
    startedAt: 1_000,
    finishedAt: 2_000 + index,
    status: "completed",
    ...overrides,
  };
}

describe("ThreadBackgroundTasksDock", () => {
  beforeEach(() => {
    invoke.mockReset();
    resetThreadBackgroundTasksDockStore();
    useAppStore.setState({ runtimeBackgroundTasksByThread: {} });
  });

  it("keeps a pending Stop when only the output action changes", async () => {
    const stop = deferred<Record<string, unknown>>();
    invoke.mockImplementation(async ({ actionId }) =>
      actionId === STOP_ACTION_ID ? stop.promise : Promise.reject(new Error("not read here")),
    );
    useAppStore.setState({
      runtimeBackgroundTasksByThread: { "thread-1": [pendingTask] },
    });
    render(dock("thread-1"));
    fireEvent.click(screen.getByRole("button", { name: "Stop Pending task" }));
    expect(screen.getByLabelText("Stopping Pending task…")).toBeInTheDocument();

    act(() => {
      useAppStore.setState({
        runtimeBackgroundTasksByThread: {
          "thread-1": [
            {
              ...pendingTask,
              outputAction: {
                id: OUTPUT_ACTION_ID,
                payload: { runKey: "two" },
              },
            },
          ],
        },
      });
    });
    expect(screen.getByLabelText("Stopping Pending task…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stop Pending task" })).not.toBeInTheDocument();

    await act(async () => stop.resolve({}));
    expect(screen.getByRole("button", { name: "Stop Pending task" })).toBeInTheDocument();
  });

  it("resets the row's pending Stop on a thread switch", async () => {
    const stop = deferred<Record<string, unknown>>();
    invoke.mockImplementation(async ({ actionId }) =>
      actionId === STOP_ACTION_ID ? stop.promise : Promise.reject(new Error("not read here")),
    );
    useAppStore.setState({
      runtimeBackgroundTasksByThread: {
        "thread-1": [pendingTask],
        "thread-2": [pendingTask],
      },
    });
    const { rerender } = render(dock("thread-1"));
    fireEvent.click(screen.getByRole("button", { name: "Stop Pending task" }));
    expect(screen.getByLabelText("Stopping Pending task…")).toBeInTheDocument();

    rerender(dock("thread-2"));
    expect(screen.getByRole("button", { name: "Stop Pending task" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Stopping Pending task…")).not.toBeInTheDocument();
    await act(async () => stop.resolve({}));
  });

  it("caps the task list height with vertical scroll when expanded in right-panel and composer placements", () => {
    const secondTask: BackgroundTask = {
      ...pendingTask,
      taskId: "worker",
      description: "Worker process",
    };
    useAppStore.setState({
      runtimeBackgroundTasksByThread: { "thread-1": [pendingTask, secondTask] },
    });

    const rightView = render(
      <AppProvider>
        <ThreadBackgroundTasksDock threadId="thread-1" placement="right" />
      </AppProvider>,
    );
    const rightSection = screen.getByRole("region", { name: "Background tasks" });
    expect(rightSection).toHaveClass(
      "[&>div>ul]:max-h-[min(30rem,60vh)]",
      "[&>div>ul]:overflow-y-auto",
    );
    expect(rightSection).not.toHaveClass("[&>div>ul]:overscroll-contain");

    fireEvent.click(screen.getByRole("button", { name: "Collapse background tasks" }));
    expect(rightSection).not.toHaveClass(
      "[&>div>ul]:max-h-[min(30rem,60vh)]",
      "[&>div>ul]:overflow-y-auto",
    );
    rightView.unmount();

    useThreadBackgroundTasksDockStore.setState({ collapsed: false });
    render(
      <AppProvider>
        <ThreadBackgroundTasksDock threadId="thread-1" placement="composer" />
      </AppProvider>,
    );
    expect(screen.getByRole("region", { name: "Background tasks" })).toHaveClass(
      "[&>div>ul]:max-h-[min(18rem,calc(45dvh-3rem))]",
    );
  });

  it("starts collapsed for finished tasks in right placement, reveals 4 inline + More on expand, supports row removal/collapse/clear, and omits them in composer", () => {
    const finished = Array.from({ length: 6 }, (_, i) => makeFinishedTask(i + 1));
    useThreadBackgroundTasksDockStore.setState({
      finishedByThread: { "thread-idle": finished },
    });

    const composerView = render(
      <AppProvider>
        <ThreadBackgroundTasksDock threadId="thread-idle" placement="composer" />
      </AppProvider>,
    );
    expect(screen.queryByRole("region", { name: "Background tasks" })).not.toBeInTheDocument();
    composerView.unmount();

    render(
      <AppProvider>
        <ThreadBackgroundTasksDock threadId="thread-idle" placement="right" />
      </AppProvider>,
    );
    const region = screen.getByRole("region", { name: "Background tasks" });
    expect(region).toHaveAttribute("data-collapsed", "true");
    expect(region).toHaveTextContent("6");
    expect(screen.queryByText("Finished task 1")).not.toBeInTheDocument();

    // Expanding an idle finished card reveals 4 newest inline + More without mutating the active collapse preference.
    fireEvent.click(screen.getByRole("button", { name: "Expand background tasks" }));
    expect(region).toHaveAttribute("data-collapsed", "false");
    expect(useThreadBackgroundTasksDockStore.getState().collapsed).toBe(false);
    for (const i of [1, 2, 3, 4]) {
      expect(screen.getByText(`Finished task ${i}`)).toBeInTheDocument();
    }
    expect(screen.queryByText("Finished task 5")).not.toBeInTheDocument();

    const moreButton = screen.getByRole("button", { name: "More, 2 tasks" });
    expect(moreButton).toHaveTextContent("More·2");
    fireEvent.click(moreButton);
    expect(screen.getByText("Finished task 5")).toBeInTheDocument();
    expect(screen.getByText("Finished task 6")).toBeInTheDocument();

    // Removing one finished row keeps the card expanded and updates the More count.
    fireEvent.click(screen.getByRole("button", { name: "Remove Finished task 2 from panel" }));
    expect(screen.queryByText("Finished task 2")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "More, 1 task" })).toBeInTheDocument();
    expect(region).toHaveTextContent("5");

    // Collapsing an idle finished card hides the entire list cleanly without flipping the active store flag.
    fireEvent.click(screen.getByRole("button", { name: "Collapse background tasks" }));
    expect(screen.queryByText("Finished task 1")).not.toBeInTheDocument();
    expect(useThreadBackgroundTasksDockStore.getState().collapsed).toBe(false);

    // Re-expanding and pressing Close permanently clears finished tasks for the thread.
    fireEvent.click(screen.getByRole("button", { name: "Expand background tasks" }));
    expect(screen.getByText("Finished task 1")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close background tasks" }));
    expect(
      useThreadBackgroundTasksDockStore.getState().finishedByThread["thread-idle"],
    ).toBeUndefined();
    expect(screen.queryByRole("region", { name: "Background tasks" })).not.toBeInTheDocument();
  });

  it("folds finished tasks behind Older while active tasks run, auto-expands on new active task, and auto-collapses once all tasks finish", () => {
    const finished = Array.from({ length: 5 }, (_, i) => makeFinishedTask(i + 1));
    const secondTask: BackgroundTask = {
      ...pendingTask,
      taskId: "worker-2",
      description: "Second active task",
      stopAction: { id: STOP_ACTION_ID, payload: { runKey: "two" } },
      outputAction: { id: OUTPUT_ACTION_ID, payload: { runKey: "two" } },
    };
    useThreadBackgroundTasksDockStore.setState({
      collapsed: true,
      finishedByThread: { "thread-mixed": finished },
    });
    useAppStore.setState({
      runtimeBackgroundTasksByThread: {},
    });

    render(
      <AppProvider>
        <ThreadBackgroundTasksDock threadId="thread-mixed" placement="right" />
      </AppProvider>,
    );
    expect(screen.queryByText("Finished task 1")).not.toBeInTheDocument();

    // Starting active tasks auto-expands the right-panel card and moves finished tasks under Older.
    act(() => {
      useAppStore.setState({
        runtimeBackgroundTasksByThread: { "thread-mixed": [pendingTask, secondTask] },
      });
    });
    expect(useThreadBackgroundTasksDockStore.getState().collapsed).toBe(false);
    expect(screen.getByText("Pending task")).toBeInTheDocument();
    expect(screen.getByText("Second active task")).toBeInTheDocument();
    expect(screen.queryByText("Finished task 1")).not.toBeInTheDocument();
    const olderButton = screen.getByRole("button", { name: "Older, 5 tasks" });
    expect(olderButton).toHaveTextContent("Older·5");
    expect(screen.getByRole("region", { name: "Background tasks" })).toHaveTextContent("2");
    fireEvent.click(olderButton);
    expect(screen.getByText("Finished task 1")).toBeInTheDocument();

    // Finishing only one of two active tasks keeps the card expanded while another still runs.
    act(() => {
      useAppStore.getState().applyRuntimeEvent("thread-mixed", {
        type: "background_tasks.changed",
        threadId: "thread-mixed",
        tasks: [pendingTask],
      });
    });
    expect(screen.getByRole("region", { name: "Background tasks" })).toHaveAttribute(
      "data-collapsed",
      "false",
    );
    expect(screen.getByText("Pending task")).toBeInTheDocument();

    // When the last active task settles, the card auto-collapses without mutating global active collapsed state.
    act(() => {
      useAppStore.getState().applyRuntimeEvent("thread-mixed", {
        type: "background_tasks.changed",
        threadId: "thread-mixed",
        tasks: [],
      });
    });
    const region = screen.getByRole("region", { name: "Background tasks" });
    expect(region).toHaveAttribute("data-collapsed", "true");
    expect(region).toHaveTextContent("7");
    expect(screen.queryByText("Pending task")).not.toBeInTheDocument();
    expect(useThreadBackgroundTasksDockStore.getState().collapsed).toBe(false);

    // Expanding after settle shows the 4 newest finished tasks inline + More · 3.
    fireEvent.click(screen.getByRole("button", { name: "Expand background tasks" }));
    expect(screen.getByText("Pending task")).toBeInTheDocument();
    expect(screen.getByText("Second active task")).toBeInTheDocument();
    expect(screen.getByText("Finished task 2")).toBeInTheDocument();
    expect(screen.queryByText("Finished task 3")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "More, 3 tasks" })).toBeInTheDocument();
  });

  it("restores Older finished rows when a new active task arrives after dismissing an active right-panel dock", () => {
    const finished = [makeFinishedTask(1)];
    const secondTask: BackgroundTask = {
      ...pendingTask,
      taskId: "worker-2",
      description: "Second active task",
      stopAction: { id: STOP_ACTION_ID, payload: { runKey: "two" } },
      outputAction: { id: OUTPUT_ACTION_ID, payload: { runKey: "two" } },
    };
    useThreadBackgroundTasksDockStore.setState({
      finishedByThread: { "thread-dismiss-mixed": finished },
    });
    useAppStore.setState({
      runtimeBackgroundTasksByThread: { "thread-dismiss-mixed": [pendingTask] },
    });

    render(
      <AppProvider>
        <ThreadBackgroundTasksDock threadId="thread-dismiss-mixed" placement="right" />
      </AppProvider>,
    );
    expect(screen.getByRole("button", { name: "Older, 1 task" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Close background tasks" }));
    expect(screen.queryByRole("region", { name: "Background tasks" })).not.toBeInTheDocument();

    // A new active task invalidates the active-task fingerprint and must also reveal Older · 1 again.
    act(() => {
      useAppStore.setState({
        runtimeBackgroundTasksByThread: {
          "thread-dismiss-mixed": [pendingTask, secondTask],
        },
      });
    });
    expect(screen.getByText("Pending task")).toBeInTheDocument();
    expect(screen.getByText("Second active task")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Older, 1 task" })).toBeInTheDocument();
  });

  it("preserves collapsed across thread switches and keeps finished row state isolated per thread", () => {
    const sharedFinished = makeFinishedTask(1);
    useThreadBackgroundTasksDockStore.setState({
      collapsed: true,
      finishedByThread: {
        "thread-b": [sharedFinished],
        "thread-c": [{ ...sharedFinished, description: "Thread C finished" }],
      },
    });
    useAppStore.setState({
      runtimeBackgroundTasksByThread: {
        "thread-a": [pendingTask],
      },
    });

    const { rerender } = render(
      <AppProvider>
        <ThreadBackgroundTasksDock threadId="thread-a" placement="right" />
      </AppProvider>,
    );
    expect(useThreadBackgroundTasksDockStore.getState().collapsed).toBe(true);

    // Switch to idle finished Thread B, then back to active Thread A -> stays collapsed.
    rerender(
      <AppProvider>
        <ThreadBackgroundTasksDock threadId="thread-b" placement="right" />
      </AppProvider>,
    );
    expect(useThreadBackgroundTasksDockStore.getState().collapsed).toBe(true);
    rerender(
      <AppProvider>
        <ThreadBackgroundTasksDock threadId="thread-a" placement="right" />
      </AppProvider>,
    );
    expect(useThreadBackgroundTasksDockStore.getState().collapsed).toBe(true);

    // Starting an active task on the same mounted thread still auto-expands, and
    // idle finished cards start collapsed per thread without leaking row expanded state.
    act(() => {
      useThreadBackgroundTasksDockStore.setState({ collapsed: false });
    });
    rerender(
      <AppProvider>
        <ThreadBackgroundTasksDock threadId="thread-b" placement="right" />
      </AppProvider>,
    );
    expect(screen.getByRole("region", { name: "Background tasks" })).toHaveAttribute(
      "data-collapsed",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Expand background tasks" }));
    fireEvent.click(screen.getByRole("button", { name: "Finished task 1" }));
    expect(screen.getByText("Output isn’t available for this task.")).toBeInTheDocument();

    rerender(
      <AppProvider>
        <ThreadBackgroundTasksDock threadId="thread-c" placement="right" />
      </AppProvider>,
    );
    expect(screen.getByRole("region", { name: "Background tasks" })).toHaveAttribute(
      "data-collapsed",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Expand background tasks" }));
    expect(screen.queryByText("Output isn’t available for this task.")).not.toBeInTheDocument();

    // Switching back to active Thread A preserves its uncollapsed active preference.
    rerender(
      <AppProvider>
        <ThreadBackgroundTasksDock threadId="thread-a" placement="right" />
      </AppProvider>,
    );
    expect(screen.getByRole("region", { name: "Background tasks" })).toHaveAttribute(
      "data-collapsed",
      "false",
    );
    expect(screen.getByText("Pending task")).toBeInTheDocument();

    rerender(
      <AppProvider>
        <ThreadBackgroundTasksDock threadId="thread-c" placement="right" />
      </AppProvider>,
    );
    act(() => {
      useThreadBackgroundTasksDockStore.setState({ collapsed: true });
      useAppStore.setState({
        runtimeBackgroundTasksByThread: { "thread-c": [pendingTask] },
      });
    });
    expect(useThreadBackgroundTasksDockStore.getState().collapsed).toBe(false);
  });

  it("excludes finished tasks and Older disclosure when placement is composer even alongside active tasks", () => {
    useThreadBackgroundTasksDockStore.setState({
      finishedByThread: { "thread-comp-mixed": [makeFinishedTask(1), makeFinishedTask(2)] },
    });
    useAppStore.setState({
      runtimeBackgroundTasksByThread: { "thread-comp-mixed": [pendingTask] },
    });

    render(
      <AppProvider>
        <ThreadBackgroundTasksDock threadId="thread-comp-mixed" placement="composer" />
      </AppProvider>,
    );
    expect(screen.getByText("Pending task")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Older/ })).not.toBeInTheDocument();
    expect(screen.queryByText("Finished task 1")).not.toBeInTheDocument();
  });
});
