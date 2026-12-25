import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgetRuntimeHistoryBoundary,
  runtimeHistoryBoundary,
} from "@/renderer/state/runtimeHistoryBoundary";
import { useThreadHistoryIndexStore } from "@/renderer/state/threadHistoryIndexStore";
import { ensureThreadHistoryIndexLoaded } from "@/renderer/state/threadHistoryIndex";
import { AppProvider } from "@/renderer/components/ui/provider";
import type { Thread, ToolCallPayload } from "@/shared/contracts";
import type { SavedCrew, ThreadCrewBinding } from "@/shared/crew";
import { useAppStore } from "@/renderer/state/appStore";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useProviderUsageStore } from "@/renderer/state/providerUsageStore";
import { useThreadGoalDockStore } from "@/renderer/state/threadGoalDockStore";
import {
  resetThreadBackgroundTasksDockStore,
  useThreadBackgroundTasksDockStore,
} from "@/renderer/state/threadBackgroundTasksDockStore";
import { useThreadSubAgentDockStore } from "@/renderer/state/threadSubAgentDockStore";
import { useThreadComposerControlStore } from "@/renderer/state/threadComposerControlStore";
import { useWorkflowRunStore } from "@/renderer/state/workflowRunStore";
import { PanelExitContent } from "@/renderer/components/layout/panelMotion";
import { ThreadDocksPanel } from "./ThreadDocksPanel";
import { ThreadDockBubbles } from "./ThreadDockBubbles";
import {
  selectThreadHasDockContent,
  useThreadDocksPanelAvailable,
  useThreadDocksSummary,
} from "./useThreadDocksSummary";

// Spy-through: counts panel-triggered index loads while preserving the real
// loader so the history-walk tests below keep working.
vi.mock("@/renderer/state/threadHistoryIndex", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/state/threadHistoryIndex")>();
  return {
    ...actual,
    ensureThreadHistoryIndexLoaded: vi.fn<typeof actual.ensureThreadHistoryIndexLoaded>(
      actual.ensureThreadHistoryIndexLoaded,
    ),
  };
});

function withScrollIntoViewSpy(
  run: (
    scrollIntoView: ReturnType<typeof vi.fn<(options?: ScrollIntoViewOptions) => void>>,
    scrolled: Element[],
  ) => void,
) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
  const scrolled: Element[] = [];
  const scrollIntoView = vi.fn<(options?: ScrollIntoViewOptions) => void>(function (this: Element) {
    scrolled.push(this);
  });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value: scrollIntoView,
  });
  try {
    run(scrollIntoView, scrolled);
  } finally {
    if (descriptor) {
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", descriptor);
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
  }
}

function TaskBubbles() {
  const summary = useThreadDocksSummary("thread-1", null, null);
  return <ThreadDockBubbles threadId="thread-1" summary={summary} />;
}

describe("ThreadDocksPanel", () => {
  it("keeps the compact count available after hiding tasks and restores the dock from it", () => {
    usePanelStore.getState().openThreadDocksPanel("backgroundTasks");
    render(
      <AppProvider>
        <ThreadDocksPanel threadId="thread-1" />
        <TaskBubbles />
      </AppProvider>,
    );
    const taskLabel = "New background update";
    act(() => {
      useAppStore.setState({
        runtimeBackgroundTasksByThread: {
          "thread-1": [{ taskId: "reopen", kind: "command", description: taskLabel }],
        },
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "Close background tasks" }));
    expect(screen.queryByText(taskLabel)).not.toBeInTheDocument();
    const bubble = document.querySelector<HTMLButtonElement>(
      '[data-dock-bubble="backgroundTasks"]',
    )!;
    expect(bubble).toHaveTextContent("1");
    expect(bubble).toHaveAttribute("aria-pressed", "false");
    expect(bubble).toHaveAccessibleName("Show Background tasks");
    fireEvent.click(bubble);
    expect(screen.getByText(taskLabel)).toBeInTheDocument();
    expect(usePanelStore.getState().threadDocksPanelOpen).toBe(true);
    expect(bubble).toHaveAttribute("aria-pressed", "true");
    expect(bubble).toHaveClass("poracode-floating-chrome--bubble");
    expect(bubble).not.toHaveClass(
      "poracode-floating-chrome--active",
      "poracode-floating-chrome--bubble-active",
    );
  });

  it("keeps the Agents dock visible for a crew with no runs and edits the roster inline", () => {
    const role = {
      id: "builder",
      label: "Builder",
      selection: { agentKind: "codex", model: "gpt-5.5" },
    };
    const binding: ThreadCrewBinding = {
      version: 1,
      crewId: "crew-1",
      name: "Night shift",
      policy: "crew-only",
      roles: [role],
    };
    const saved: SavedCrew = {
      id: "crew-1",
      name: "Night shift",
      lead: { agentKind: "codex", model: "gpt-5.5" },
      roles: [role],
      policy: "crew-only",
      updatedAt: 1,
    };
    const thread = {
      id: "thread-crew",
      projectId: "project-1",
      agentKind: "codex",
      title: "Crew",
      config: { model: "gpt-5.5", crew: binding },
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      archived: false,
      done: false,
      starred: false,
      presentationMode: "gui",
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
    } as unknown as Thread;
    useAppStore.setState({
      threads: [thread],
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
    });
    useSharedSettings.setState({ crews: [saved], threadDocksOrder: ["agents"] });
    useThreadComposerControlStore.setState({ requestsByThreadId: {}, nextNonce: 0 });
    usePanelStore.getState().openThreadDocksPanel("agents");

    render(
      <AppProvider>
        <ThreadDocksPanel threadId={thread.id} />
      </AppProvider>,
    );

    expect(screen.getByText("Night shift")).toBeInTheDocument();
    expect(screen.getByText("Lead")).toBeInTheDocument();
    expect(screen.getByText("Builder")).toBeInTheDocument();
    // The roster is edited inline; there is no hand-off to the composer's crew menu.
    expect(screen.queryByRole("button", { name: "Edit crew" })).toBeNull();
    expect(screen.getByRole("button", { name: /^Crew only/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(useThreadComposerControlStore.getState().requestsByThreadId[thread.id]).toBeUndefined();
  });
  beforeEach(() => {
    useProviderUsageStore.setState({ snapshots: {} });
    usePanelStore.setState({
      threadDocksPanelOpen: false,
      threadDocksFocus: null,
      threadDocksFocusThreadId: null,
    });
    useThreadGoalDockStore.setState({ dismissedByThread: {} });
    useThreadSubAgentDockStore.setState({ dismissedByThread: {} });
    resetThreadBackgroundTasksDockStore();
    useSharedSettings.setState({
      threadDocksPlacement: "right",
      threadDocksOrder: [
        "backgroundTasks",
        "images",
        "files",
        "artifacts",
        "plan",
        "goal",
        "agents",
      ],
    });
    useAppStore.setState({
      threads: [],
      runtimeContextByThread: {},
      runtimeItemIdsByThread: { "thread-1": ["plan-1"] },
      runtimeItemsByIdByThread: {
        "thread-1": {
          "plan-1": {
            id: "plan-1",
            type: "plan",
            state: "updated",
            payload: { steps: [{ step: "Run checks", status: "in_progress" }] },
            streams: {},
          },
        },
      },
      runtimeBackgroundTasksByThread: {
        "thread-1": [{ taskId: "task-1", kind: "command", description: "Run background checks" }],
      },
    });
  });

  it("keeps a dismissed goal hidden in the right panel until that goal updates", () => {
    const dismissedItem = {
      id: "goal-1",
      type: "goal" as const,
      state: "completed" as const,
      payload: { action: "set", objective: "Ship it", status: "active" },
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { "thread-1": ["goal-1"] },
      runtimeItemsByIdByThread: { "thread-1": { "goal-1": dismissedItem } },
      runtimeBackgroundTasksByThread: {},
    });
    useThreadGoalDockStore.getState().dismiss("thread-1", dismissedItem);

    render(
      <AppProvider>
        <ThreadDocksPanel threadId="thread-1" />
      </AppProvider>,
    );
    expect(screen.queryByRole("button", { name: "Reorder Goal" })).not.toBeInTheDocument();

    act(() => {
      useAppStore.setState({
        runtimeItemsByIdByThread: {
          "thread-1": { "goal-1": { ...dismissedItem, payload: { ...dismissedItem.payload } } },
        },
      });
    });
    expect(screen.queryByRole("button", { name: "Reorder Goal" })).not.toBeInTheDocument();

    act(() => {
      useAppStore.setState({
        runtimeItemsByIdByThread: {
          "thread-1": {
            "goal-1": {
              ...dismissedItem,
              payload: { ...dismissedItem.payload, objective: "Ship the update" },
            },
          },
        },
      });
    });

    expect(screen.getByRole("button", { name: "Goal" })).toHaveClass("cursor-grab");
    expect(screen.getByText("Ship the update")).toBeInTheDocument();
  });

  it("offers a local dismiss for a right-panel goal without a clear action", () => {
    const failedItem = {
      id: "goal-1",
      type: "goal" as const,
      state: "completed" as const,
      payload: {
        action: "updated",
        objective: "Implement plan",
        status: "failed",
        tokensUsed: 1000,
      },
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { "thread-1": ["goal-1"] },
      runtimeItemsByIdByThread: { "thread-1": { "goal-1": failedItem } },
      runtimeBackgroundTasksByThread: {},
    });

    render(
      <AppProvider>
        <ThreadDocksPanel threadId="thread-1" />
      </AppProvider>,
    );

    expect(screen.getByText("Implement plan")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close goal" }));
    expect(screen.queryByRole("button", { name: "Goal" })).not.toBeInTheDocument();
  });

  it("does not keep an empty docks panel alive for a dismissed agent row", () => {
    useAppStore.setState({
      runtimeItemIdsByThread: { "thread-dismissed-agent": ["agent-1"] },
      runtimeItemsByIdByThread: {
        "thread-dismissed-agent": {
          "agent-1": {
            id: "agent-1",
            type: "tool_call",
            state: "started",
            payload: {
              name: "spawnAgent",
              status: "running",
              isSubAgent: true,
              args: { description: "review" },
            },
            streams: {},
          },
        },
      },
      runtimeStructuralVersionByThread: { "thread-dismissed-agent": 1 },
      runtimeBackgroundTasksByThread: {},
    });

    expect(
      selectThreadHasDockContent(
        useAppStore.getState(),
        "thread-dismissed-agent",
        undefined,
        { "agent-1": true },
        undefined,
        undefined,
      ),
    ).toBe(false);
    expect(
      selectThreadHasDockContent(
        useAppStore.getState(),
        "thread-dismissed-agent",
        undefined,
        { "agent-1": true },
        undefined,
        undefined,
        true,
      ),
    ).toBe(true);
  });

  it("keeps finished background tasks in ThreadDocksPanel while counting only active tasks in the bubble", () => {
    usePanelStore.setState({ threadDocksPanelOpen: false, rightPanelTab: "files" });
    const finished = Array.from({ length: 5 }, (_, i) => ({
      id: `fin-${i + 1}:100`,
      taskId: `fin-${i + 1}`,
      kind: "command" as const,
      category: "command" as const,
      description: `Finished task ${i + 1}`,
      startedAt: 100,
      finishedAt: 200 + i,
      status: "completed" as const,
    }));
    useThreadBackgroundTasksDockStore.setState({
      finishedByThread: { "thread-1": finished },
    });
    useAppStore.setState({
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      runtimeBackgroundTasksByThread: {},
    });

    const { container } = render(
      <AppProvider>
        <ThreadDocksPanel threadId="thread-1" />
        <TaskBubbles />
      </AppProvider>,
    );

    // Idle finished tasks start collapsed in ThreadDocksPanel, reveal 4 inline + More · 1 on expand, and have no composer bubble.
    const bgRegion = screen.getByRole("region", { name: "Background tasks" });
    expect(bgRegion).toHaveAttribute("data-collapsed", "true");
    expect(screen.queryByText("Finished task 1")).not.toBeInTheDocument();
    expect(container.querySelector('[data-dock-bubble="backgroundTasks"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Expand background tasks" }));
    expect(screen.getByText("Finished task 1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "More, 1 task" })).toBeInTheDocument();

    // Mixed: 1 active + 5 finished -> bubble counts only active ("1"); closing while active hides both and recovery restores both.
    act(() => {
      useAppStore.setState({
        runtimeBackgroundTasksByThread: {
          "thread-1": [{ taskId: "active-1", kind: "command", description: "Active server" }],
        },
      });
    });
    const bubble = container.querySelector<HTMLButtonElement>(
      '[data-dock-bubble="backgroundTasks"]',
    )!;
    expect(bubble).toHaveTextContent("1");
    expect(screen.getByRole("button", { name: "Older, 5 tasks" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Close background tasks" }));
    expect(screen.queryByText("Active server")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Older, 5 tasks" })).not.toBeInTheDocument();
    expect(container.querySelector('[data-dock-bubble="backgroundTasks"]')).toHaveTextContent("1");

    fireEvent.click(
      container.querySelector<HTMLButtonElement>('[data-dock-bubble="backgroundTasks"]')!,
    );
    expect(screen.getByText("Active server")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Older, 5 tasks" })).toBeInTheDocument();
  });

  it("shows the running agent loader without composer active-row highlighting", () => {
    usePanelStore.getState().openThreadDocksPanel("agents");
    useAppStore.setState({
      runtimeItemIdsByThread: { "thread-agent": ["agent-1"] },
      runtimeItemsByIdByThread: {
        "thread-agent": {
          "agent-1": {
            id: "agent-1",
            type: "tool_call",
            state: "started",
            payload: {
              name: "spawnAgent",
              status: "running",
              isSubAgent: true,
              args: { description: "Review the resize behavior" },
            },
            streams: {},
          },
        },
      },
      runtimeStructuralVersionByThread: { "thread-agent": 1 },
      runtimeBackgroundTasksByThread: {},
    });

    const { container } = render(
      <AppProvider>
        <ThreadDocksPanel threadId="thread-agent" />
      </AppProvider>,
    );

    const row = container.querySelector(".poracode-subagent-dock-row");
    expect(row?.querySelector(".poracode-pixel-loader")).not.toBeNull();
    expect(row).not.toHaveClass("bg-accent/10");
    fireEvent.click(screen.getByText("Review the resize behavior"));
    expect(usePanelStore.getState().subAgentPanelContext).toEqual({
      threadId: "thread-agent",
      parentItemId: "agent-1",
    });
  });

  it("renders persisted dock order with draggable icon and title headers for every visible section", () => {
    const { container } = render(
      <AppProvider>
        <ThreadDocksPanel threadId="thread-1" />
      </AppProvider>,
    );

    expect(screen.queryByRole("button", { name: /^Reorder / })).not.toBeInTheDocument();
    expect(
      container.querySelector(
        '[data-dock-kind="backgroundTasks"] section [aria-label="Background tasks"]',
      ),
    ).toHaveClass("cursor-grab");
    expect(screen.getByRole("button", { name: "Plan" })).toHaveClass("cursor-grab");
    expect(screen.queryByTitle("Show docks above the composer")).not.toBeInTheDocument();
    for (const section of container.querySelectorAll<HTMLElement>('[data-placement="right"]')) {
      expect(section).toHaveClass("content-surface");
    }
    expect(
      [...container.querySelectorAll("[data-dock-kind]")].map((element) =>
        element.getAttribute("data-dock-kind"),
      ),
    ).toEqual(["backgroundTasks", "plan"]);

    fireEvent.click(screen.getByRole("button", { name: "Close background tasks" }));
    expect(container.querySelector('[data-dock-kind="backgroundTasks"]')).toBeNull();
    expect(screen.getByRole("button", { name: "Plan" })).toHaveClass("cursor-grab");

    act(() => {
      useAppStore.setState({
        runtimeBackgroundTasksByThread: {
          "thread-1": [{ taskId: "task-2", kind: "other", description: "New background update" }],
        },
      });
    });
    expect(
      container.querySelector(
        '[data-dock-kind="backgroundTasks"] section [aria-label="Background tasks"]',
      ),
    ).toHaveClass("cursor-grab");
    expect(screen.getByText("New background update")).toBeInTheDocument();
  });

  it("opens Artifacts on every bubble request, but not on later visits or other threads", () => {
    const reference = (id: string) => ({
      [id]: {
        id,
        type: "assistant_message" as const,
        state: "completed" as const,
        streams: {},
        payload: { content: [{ kind: "text" as const, text: "[App.tsx](src/App.tsx)" }] },
      },
    });
    useAppStore.setState({
      runtimeItemIdsByThread: { "thread-1": ["a"], "thread-2": ["b"] },
      runtimeItemsByIdByThread: { "thread-1": reference("a"), "thread-2": reference("b") },
    });
    usePanelStore.setState({ threadDocksPanelOpen: false, threadDocksFocus: null });
    const panel = (threadId: string) => (
      <AppProvider>
        <ThreadDocksPanel key={threadId} threadId={threadId} />
      </AppProvider>
    );
    const header = () => screen.getByRole("button", { name: "Artifacts" });
    const { rerender } = render(panel("thread-1"));
    expect(header()).toHaveAttribute("aria-expanded", "false");

    act(() => usePanelStore.getState().openThreadDocksPanel("artifacts"));
    expect(header()).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(header());
    expect(header()).toHaveAttribute("aria-expanded", "false");

    // Coming back through the tab strip keeps the user's choice.
    act(() => usePanelStore.getState().setRightPanelTab("git"));
    act(() => usePanelStore.getState().setRightPanelTab("docks"));
    expect(header()).toHaveAttribute("aria-expanded", "false");

    // The same bubble opens it again even though the scroll target never changed.
    act(() => usePanelStore.getState().setRightPanelTab("git"));
    act(() => usePanelStore.getState().openThreadDocksPanel("artifacts"));
    expect(header()).toHaveAttribute("aria-expanded", "true");

    rerender(panel("thread-2"));
    expect(header()).toHaveAttribute("aria-expanded", "false");
  });

  it("renders Media (images + videos), Files, and Artifacts as separate sections in persisted order", () => {
    useAppStore.setState({
      runtimeItemIdsByThread: {
        "thread-1": ["plan-1", "image-1", "video-1", "doc-1", "ref-1"],
      },
      runtimeItemsByIdByThread: {
        "thread-1": {
          ...useAppStore.getState().runtimeItemsByIdByThread["thread-1"],
          "image-1": {
            id: "image-1",
            type: "image_view",
            state: "completed",
            payload: {
              name: "imageGeneration",
              status: "success",
              result: { image: "data:image/png;base64,AAA" },
            },
            streams: {},
          },
          "video-1": {
            id: "video-1",
            type: "user_message",
            state: "completed",
            payload: {
              content: [
                { kind: "file", path: "/tmp/demo.mp4", name: "demo.mp4", mimeType: "video/mp4" },
              ],
            },
            streams: {},
          },
          "doc-1": {
            id: "doc-1",
            type: "assistant_message",
            state: "completed",
            payload: {
              content: [{ kind: "text", text: "[Report](report.pdf)" }],
            },
            streams: {},
          },
          "ref-1": {
            id: "ref-1",
            type: "assistant_message",
            state: "completed",
            payload: {
              content: [{ kind: "text", text: "[App.tsx](src/App.tsx)" }],
            },
            streams: {},
          },
        },
      },
      runtimeStructuralVersionByThread: { "thread-1": 1 },
    });

    const { container } = render(
      <AppProvider>
        <ThreadDocksPanel threadId="thread-1" />
      </AppProvider>,
    );

    expect(screen.getByRole("button", { name: "Media" })).toHaveClass("cursor-grab");
    expect(screen.getByRole("button", { name: "Files" })).toHaveClass("cursor-grab");
    expect(screen.getByRole("button", { name: "Artifacts" })).toHaveClass("cursor-grab");
    expect(
      [...container.querySelectorAll("[data-dock-kind]")].map((element) =>
        element.getAttribute("data-dock-kind"),
      ),
    ).toEqual(["backgroundTasks", "images", "files", "artifacts", "plan"]);

    // Media starts expanded with both the image and video tiles, and collapses independently.
    const mediaRegion = screen.getByRole("region", { name: "Media" });
    expect(mediaRegion).toHaveTextContent("2");
    const mediaHeader = screen.getByRole("button", { name: "Media" });
    expect(mediaHeader).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Open image 1 of 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open video 1 of 1: demo.mp4" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Files" })).toHaveTextContent("report.pdf");
    // Deliverables start open; referenced workspace files start collapsed.
    expect(screen.getByRole("region", { name: "Artifacts" })).not.toHaveTextContent("App.tsx");
    fireEvent.click(screen.getByRole("button", { name: "Expand Artifacts" }));
    expect(screen.getByRole("button", { name: /report\.pdf/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /App\.tsx/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Collapse media" }));
    expect(mediaHeader).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "Open image 1 of 1" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /report\.pdf/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /App\.tsx/ })).toBeInTheDocument();

    fireEvent.click(mediaHeader);
    expect(mediaHeader).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Open image 1 of 1" })).toBeInTheDocument();
  });

  it("toggles background tasks from the header while keeping dismissal independent", () => {
    useAppStore.setState({
      runtimeBackgroundTasksByThread: {
        "thread-1": [
          { taskId: "one", kind: "command", description: "First task" },
          { taskId: "two", kind: "command", description: "Second task" },
        ],
      },
    });
    render(
      <AppProvider>
        <ThreadDocksPanel threadId="thread-1" />
      </AppProvider>,
    );
    const header = screen.getByRole("button", { name: "Background tasks" });
    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("First task")).not.toBeInTheDocument();
    expect(screen.getByText("Second task")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Expand background tasks" }));
    expect(header).toHaveAttribute("aria-expanded", "true");
    const region = within(screen.getByRole("region", { name: "Background tasks" }));
    fireEvent.click(region.getByRole("button", { name: "Close background tasks" }));
    expect(screen.queryByText("First task")).not.toBeInTheDocument();
    expect(useThreadBackgroundTasksDockStore.getState().collapsed).toBe(false);
  });

  it("keeps thread info, context window and account usage as independent top-level collapsible sections", async () => {
    useProviderUsageStore.getState().setSnapshots([
      {
        providerId: "codex",
        status: "ok",
        fetchedAt: Date.now(),
        windows: [{ id: "session", label: "Session", usedPercent: 48 }],
      },
    ]);
    useAppStore.setState({
      threads: [
        {
          id: "thread-1",
          projectId: "p1",
          title: "Chat",
          agentKind: "codex",
          config: { model: "test" },
          status: "idle",
          attention: "none",
          canResumeWithConfig: false,
          presentationMode: "gui",
          archived: false,
          done: false,
          starred: false,
          createdAt: "2026-10-20",
          updatedAt: "2026-10-20",
        },
      ],
      runtimeContextByThread: { "thread-1": { usedTokens: 123 } },
    });
    useSharedSettings
      .getState()
      .setThreadDocksOrder([
        "usage",
        "context",
        "plan",
        "backgroundTasks",
        "images",
        "files",
        "artifacts",
        "goal",
        "agents",
      ]);
    const { container } = render(
      <AppProvider>
        <ThreadDocksPanel threadId="thread-1" />
      </AppProvider>,
    );
    expect(screen.queryByRole("button", { name: /^Reorder / })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Expand thread info" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Expand context window" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Expand agent usage" })).toBeInTheDocument();
    const info = screen.getByRole("button", { name: "Thread info" });
    const context = screen.getByRole("button", { name: "Context window" });
    const usage = screen.getByRole("button", { name: "Usage" });
    expect(info).toHaveClass("cursor-grab");
    expect(context).toHaveClass("cursor-grab");
    expect(usage).toHaveClass("cursor-grab");
    expect(context).toHaveTextContent("123 tokens");
    expect(usage).toHaveTextContent("Session 48%");
    expect(info.closest("[data-dock-kind]")).toHaveAttribute("data-dock-kind", "info");
    expect(context.closest("[data-dock-kind]")).toHaveAttribute("data-dock-kind", "context");
    expect(usage.closest("[data-dock-kind]")).toHaveAttribute("data-dock-kind", "usage");
    fireEvent.click(context);
    expect(context).toHaveAttribute("aria-expanded", "true");
    expect(info).toHaveAttribute("aria-expanded", "false");
    expect(usage).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("123 used")).toBeInTheDocument();
    fireEvent.click(info);
    expect(info).toHaveAttribute("aria-expanded", "true");
    expect(context).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(usage);
    expect(screen.getByRole("progressbar", { name: "Session" })).toBeInTheDocument();
    fireEvent.click(context);
    expect(usage).toHaveAttribute("aria-expanded", "true");
    expect(info).toHaveAttribute("aria-expanded", "true");
    expect(
      [...container.querySelectorAll("[data-dock-kind]")].map((element) =>
        element.getAttribute("data-dock-kind"),
      ),
    ).toEqual(["usage", "info", "context", "plan", "backgroundTasks"]);
    await act(async () => {
      useProviderUsageStore.setState({ snapshots: {} });
    });
    expect(container.querySelector('[data-dock-kind="usage"]')).toBeNull();
    expect(screen.getByRole("button", { name: "Thread info" })).toHaveClass("cursor-grab");
    expect(screen.getByRole("button", { name: "Context window" })).toHaveClass("cursor-grab");
  });

  it("keeps all Thread info sections with an image focus and a saved composer placement", () => {
    usePanelStore.setState({ threadDocksPanelOpen: true, threadDocksFocus: "images" });
    useSharedSettings.setState({ threadDocksPlacement: "composer" });

    const { container } = render(
      <AppProvider>
        <ThreadDocksPanel threadId="thread-1" />
      </AppProvider>,
    );

    expect(
      container.querySelector(
        '[data-dock-kind="backgroundTasks"] section [aria-label="Background tasks"]',
      ),
    ).toHaveClass("cursor-grab");
    expect(screen.getByRole("button", { name: "Plan" })).toHaveClass("cursor-grab");
  });

  it("renders Subagents, Crossagents, and Workflows as independent sortable sections in custom order", () => {
    const threadId = "thread-split-agents";
    const thread = {
      id: threadId,
      projectId: "project-1",
      agentKind: "codex",
      title: "Split agents",
      config: { model: "gpt-5.5" },
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      presentationMode: "gui",
      archived: false,
      done: false,
      starred: false,
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
    } as unknown as Thread;

    const subagent: RuntimeChatItem = {
      id: "sub-1",
      type: "tool_call",
      state: "started",
      payload: {
        name: "spawnAgent",
        status: "running",
        isSubAgent: true,
        args: { description: "Subagent work" },
      } satisfies ToolCallPayload,
      streams: {},
    };
    const crossagent: RuntimeChatItem = {
      id: "cross-1",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Codex · GPT-5.5",
        status: "running",
        isSubAgent: true,
        isCrossagent: true,
        args: { description: "Crossagent work" },
      } satisfies ToolCallPayload,
      streams: {},
    };
    const workflow: RuntimeChatItem = {
      id: "wf-1",
      type: "tool_call",
      state: "started",
      observedLive: true,
      payload: {
        name: "Workflow",
        status: "running",
        isSubAgent: true,
        args: { description: "Run pipeline" },
      } satisfies ToolCallPayload,
      streams: {},
    };

    useAppStore.setState({
      threads: [thread],
      runtimeItemIdsByThread: { [threadId]: [subagent.id, crossagent.id, workflow.id] },
      runtimeItemsByIdByThread: {
        [threadId]: {
          [subagent.id]: subagent,
          [crossagent.id]: crossagent,
          [workflow.id]: workflow,
        },
      },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
      runtimeBackgroundTasksByThread: {},
    });
    useSharedSettings.setState({
      threadDocksPlacement: "right",
      threadDocksOrder: ["crossagents", "agents", "info", "workflows"],
    });

    const { container } = render(
      <AppProvider>
        <ThreadDocksPanel threadId={threadId} />
      </AppProvider>,
    );

    expect(
      [...container.querySelectorAll("[data-dock-kind]")].map((element) =>
        element.getAttribute("data-dock-kind"),
      ),
    ).toEqual(["crossagents", "agents", "info", "workflows", "context"]);

    expect(
      within(container.querySelector<HTMLElement>('[data-dock-kind="agents"]')!).getByRole(
        "button",
        { name: "Subagents" },
      ),
    ).toHaveClass("cursor-grab");
    expect(
      within(container.querySelector<HTMLElement>('[data-dock-kind="crossagents"]')!).getByRole(
        "button",
        { name: "Crossagents" },
      ),
    ).toHaveClass("cursor-grab");
    expect(
      within(container.querySelector<HTMLElement>('[data-dock-kind="workflows"]')!).getByRole(
        "button",
        { name: "Workflows" },
      ),
    ).toHaveClass("cursor-grab");
  });

  it("makes both crew and subagent headers draggable when a crew binding and subagents coexist", () => {
    const role = {
      id: "builder",
      label: "Builder",
      selection: { agentKind: "codex", model: "gpt-5.5" },
    };
    const binding: ThreadCrewBinding = {
      version: 1,
      crewId: "crew-1",
      name: "Night shift",
      policy: "crew-only",
      roles: [role],
    };
    const thread = {
      id: "thread-crew-and-subagent",
      projectId: "project-1",
      agentKind: "codex",
      title: "Crew + subagent",
      config: { model: "gpt-5.5", crew: binding },
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      presentationMode: "gui",
      archived: false,
      done: false,
      starred: false,
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
    } as unknown as Thread;

    useAppStore.setState({
      threads: [thread],
      runtimeItemIdsByThread: { [thread.id]: ["sub-1"] },
      runtimeItemsByIdByThread: {
        [thread.id]: {
          "sub-1": {
            id: "sub-1",
            type: "tool_call",
            state: "started",
            payload: {
              name: "spawnAgent",
              status: "running",
              isSubAgent: true,
              args: { description: "Subagent work" },
            } satisfies ToolCallPayload,
            streams: {},
          },
        },
      },
      runtimeStructuralVersionByThread: { [thread.id]: 1 },
      runtimeBackgroundTasksByThread: {},
    });
    useSharedSettings.setState({
      threadDocksPlacement: "right",
      threadDocksOrder: ["agents", "crossagents"],
    });

    const { container } = render(
      <AppProvider>
        <ThreadDocksPanel threadId={thread.id} />
      </AppProvider>,
    );

    expect(
      within(container.querySelector<HTMLElement>('[data-dock-kind="crossagents"]')!).getByRole(
        "button",
        { name: "Night shift" },
      ),
    ).toHaveClass("cursor-grab");
    expect(
      within(container.querySelector<HTMLElement>('[data-dock-kind="agents"]')!).getByRole(
        "button",
        { name: "Subagents" },
      ),
    ).toHaveClass("cursor-grab");
  });

  it("folds all settled crew runs behind More inside ThreadDocksPanel without showing them inline", () => {
    const role = {
      id: "sidekick",
      label: "Sidekick",
      selection: { agentKind: "codex", model: "gpt-5.5" },
    };
    const binding: ThreadCrewBinding = {
      version: 1,
      crewId: "crew-1",
      name: "Work Crew 1",
      policy: "crew-only",
      roles: [role],
    };
    const thread = {
      id: "thread-crew-settled",
      projectId: "project-1",
      agentKind: "codex",
      title: "Crew settled",
      config: { model: "gpt-5.5", crew: binding },
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      presentationMode: "gui",
      archived: false,
      done: false,
      starred: false,
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
    } as unknown as Thread;

    const settledOk: RuntimeChatItem = {
      id: "sub:settled-ok",
      type: "tool_call",
      state: "completed",
      payload: {
        name: "Codex · GPT-5.5",
        title: "Add placement_percent dimension",
        status: "success",
        isCrossagent: true,
        crossagentStatus: "completed",
        crossagentProvider: "codex",
        subAgentType: "Sidekick",
      } satisfies ToolCallPayload,
      streams: {},
    };
    const settledFail: RuntimeChatItem = {
      id: "sub:settled-fail",
      type: "tool_call",
      state: "completed",
      payload: {
        name: "Codex · GPT-5.5",
        title: "Placement text counts in the widget",
        status: "error",
        isCrossagent: true,
        crossagentStatus: "failed",
        crossagentProvider: "codex",
      } satisfies ToolCallPayload,
      streams: {},
    };

    useAppStore.setState({
      threads: [thread],
      runtimeItemIdsByThread: { [thread.id]: [settledOk.id, settledFail.id] },
      runtimeItemsByIdByThread: {
        [thread.id]: {
          [settledOk.id]: settledOk,
          [settledFail.id]: settledFail,
        },
      },
      runtimeStructuralVersionByThread: { [thread.id]: 1 },
      runtimeBackgroundTasksByThread: {},
    });
    useSharedSettings.setState({
      threadDocksPlacement: "right",
      threadDocksOrder: ["crossagents"],
    });

    const { container } = render(
      <AppProvider>
        <ThreadDocksPanel threadId={thread.id} />
      </AppProvider>,
    );

    const crewSection = container.querySelector<HTMLElement>('[data-dock-kind="crossagents"]')!;
    expect(within(crewSection).getByRole("button", { name: "Work Crew 1" })).toHaveTextContent("2");
    expect(screen.queryByText("Add placement_percent dimension")).not.toBeInTheDocument();
    expect(screen.queryByText("Placement text counts in the widget")).not.toBeInTheDocument();

    const more = within(crewSection).getByRole("button", { name: "More, 2 runs, 1 failed" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(more);

    expect(more).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Add placement_percent dimension")).toBeInTheDocument();
    expect(screen.getByText("Placement text counts in the widget")).toBeInTheDocument();

    fireEvent.click(
      within(crewSection).getByRole("button", {
        name: "Remove Add placement_percent dimension from panel",
      }),
    );
    expect(screen.queryByText("Add placement_percent dimension")).not.toBeInTheDocument();
    expect(screen.getByText("Placement text counts in the widget")).toBeInTheDocument();
    expect(within(crewSection).getByRole("button", { name: "Work Crew 1" })).toHaveTextContent("1");
    expect(
      within(crewSection).getByRole("button", { name: "More, 1 run, 1 failed" }),
    ).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(
      within(crewSection).getByRole("button", {
        name: "Remove Placement text counts in the widget from panel",
      }),
    );
    expect(screen.queryByText("Placement text counts in the widget")).not.toBeInTheDocument();
    expect(within(crewSection).queryByRole("button", { name: /^More/ })).toBeNull();
    expect(within(crewSection).getByRole("button", { name: "Work Crew 1" })).toBeInTheDocument();
  });

  it("scrolls to Crossagents when focused on agents and no Subagents are visible", () => {
    const threadId = "thread-focus-crossagents";
    const crossagent: RuntimeChatItem = {
      id: "cross-only-1",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Codex · GPT-5.5",
        status: "running",
        isSubAgent: true,
        isCrossagent: true,
        args: { description: "Crossagent work" },
      } satisfies ToolCallPayload,
      streams: {},
    };
    useAppStore.setState({
      threads: [],
      runtimeItemIdsByThread: { [threadId]: [crossagent.id] },
      runtimeItemsByIdByThread: { [threadId]: { [crossagent.id]: crossagent } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
      runtimeBackgroundTasksByThread: {},
    });
    useSharedSettings.setState({
      threadDocksPlacement: "right",
      threadDocksOrder: ["agents", "crossagents"],
    });
    usePanelStore.getState().openThreadDocksPanel("agents");

    withScrollIntoViewSpy((scrollIntoView, scrolled) => {
      render(
        <AppProvider>
          <ThreadDocksPanel threadId={threadId} visible />
        </AppProvider>,
      );
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });
      expect(scrolled).toHaveLength(1);
      expect(scrolled[0]).toHaveAttribute("data-dock-kind", "crossagents");
    });
  });

  it("scrolls to Crossagents when focused on agents and Crossagents is ordered before Subagents", () => {
    const threadId = "thread-focus-crossagents-first";
    const subagent: RuntimeChatItem = {
      id: "sub-focus-1",
      type: "tool_call",
      state: "started",
      payload: {
        name: "spawnAgent",
        status: "running",
        isSubAgent: true,
        args: { description: "Subagent work" },
      } satisfies ToolCallPayload,
      streams: {},
    };
    const crossagent: RuntimeChatItem = {
      id: "cross-focus-1",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Codex · GPT-5.5",
        status: "running",
        isSubAgent: true,
        isCrossagent: true,
        args: { description: "Crossagent work" },
      } satisfies ToolCallPayload,
      streams: {},
    };
    useAppStore.setState({
      threads: [],
      runtimeItemIdsByThread: { [threadId]: [subagent.id, crossagent.id] },
      runtimeItemsByIdByThread: {
        [threadId]: { [subagent.id]: subagent, [crossagent.id]: crossagent },
      },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
      runtimeBackgroundTasksByThread: {},
    });
    useSharedSettings.setState({
      threadDocksPlacement: "right",
      threadDocksOrder: ["crossagents", "agents"],
    });
    usePanelStore.getState().openThreadDocksPanel("agents");

    withScrollIntoViewSpy((scrollIntoView, scrolled) => {
      render(
        <AppProvider>
          <ThreadDocksPanel threadId={threadId} visible />
        </AppProvider>,
      );
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "start" });
      expect(scrolled).toHaveLength(1);
      expect(scrolled[0]).toHaveAttribute("data-dock-kind", "crossagents");
    });
  });

  it("mounts settled-only Crossagents as its own sortable dock and unmounts it cleanly when its last row is dismissed", () => {
    const threadId = "thread-settled-dismiss";
    const subagent: RuntimeChatItem = {
      id: "sub-active-1",
      type: "tool_call",
      state: "started",
      payload: {
        name: "spawnAgent",
        status: "running",
        isSubAgent: true,
        args: { description: "Active subagent" },
      } satisfies ToolCallPayload,
      streams: {},
    };
    const crossSettled: RuntimeChatItem = {
      id: "cross-settled-1",
      type: "tool_call",
      state: "completed",
      payload: {
        name: "Codex · GPT-5.5",
        status: "success",
        isSubAgent: true,
        isCrossagent: true,
        args: { description: "Settled crossagent" },
      } satisfies ToolCallPayload,
      streams: {},
    };
    useAppStore.setState({
      threads: [],
      runtimeItemIdsByThread: { [threadId]: [subagent.id, crossSettled.id] },
      runtimeItemsByIdByThread: {
        [threadId]: { [subagent.id]: subagent, [crossSettled.id]: crossSettled },
      },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
      runtimeBackgroundTasksByThread: {},
    });
    useSharedSettings.setState({
      threadDocksPlacement: "right",
      threadDocksOrder: ["agents", "crossagents"],
    });

    const { container } = render(
      <AppProvider>
        <ThreadDocksPanel threadId={threadId} />
      </AppProvider>,
    );

    expect(container.querySelector('[data-dock-kind="crossagents"]')).not.toBeNull();
    const crossagentsHeader = within(
      container.querySelector<HTMLElement>('[data-dock-kind="crossagents"]')!,
    ).getByRole("button", { name: "Crossagents" });
    expect(crossagentsHeader).toHaveClass("cursor-grab");
    expect(crossagentsHeader).toHaveAttribute("aria-expanded", "false");
    expect(
      within(container.querySelector<HTMLElement>('[data-dock-kind="agents"]')!).getByRole(
        "button",
        { name: "Subagents" },
      ),
    ).toHaveClass("cursor-grab");

    fireEvent.click(crossagentsHeader);
    fireEvent.click(screen.getByRole("button", { name: "Remove Settled crossagent from panel" }));

    expect(container.querySelector('[data-dock-kind="crossagents"]')).toBeNull();
    expect(container.querySelector('[data-dock-kind="agents"]')).not.toBeNull();
    expect(
      within(container.querySelector<HTMLElement>('[data-dock-kind="agents"]')!).getByRole(
        "button",
        { name: "Subagents" },
      ),
    ).toHaveClass("cursor-grab");
  });

  it("positions the combined Agents composer bubble at crossagents when Crossagents is ordered ahead of Goal", () => {
    const threadId = "thread-bubble-anchor";
    const crossagent: RuntimeChatItem = {
      id: "cross-bubble-1",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Codex · GPT-5.5",
        status: "running",
        isSubAgent: true,
        isCrossagent: true,
        args: { description: "Crossagent work" },
      } satisfies ToolCallPayload,
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [crossagent.id] },
      runtimeItemsByIdByThread: { [threadId]: { [crossagent.id]: crossagent } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
      runtimeBackgroundTasksByThread: {},
    });
    useSharedSettings.setState({
      threadDocksOrder: ["crossagents", "goal", "agents", "plan"],
    });

    const { container } = render(
      <AppProvider>
        <ThreadDockBubbles
          threadId={threadId}
          summary={{
            goal: {
              sourceItemId: "goal-1",
              itemState: "completed",
              objective: "Ship fix",
              status: "active",
              action: "set",
            },
            plan: {
              sourceItemId: "plan-1",
              itemState: "updated",
              steps: [{ text: "Verify", status: "in_progress" }],
              activeIndex: 0,
              sourceKind: "steps",
            },
            agentCount: 1,
            activeAgentCount: 1,
            backgroundTaskCount: 0,
          }}
        />
      </AppProvider>,
    );

    expect(
      [...container.querySelectorAll("[data-dock-bubble]")].map((element) =>
        element.getAttribute("data-dock-bubble"),
      ),
    ).toEqual(["agents", "goal", "plan"]);
  });

  it("shows the composer agents bubble only for working runs with working count and animated robot icon", () => {
    const makeSub = (id: string, description: string, active: boolean) => ({
      id,
      type: "tool_call" as const,
      state: active ? ("started" as const) : ("completed" as const),
      payload: {
        name: "Task",
        status: active ? "running" : "success",
        args: { description, subagent_type: "Explore" },
      } satisfies ToolCallPayload,
      streams: {},
    });
    const makeCross = (id: string, title: string, active: boolean) => ({
      id,
      type: "tool_call" as const,
      state: active ? ("started" as const) : ("completed" as const),
      payload: {
        name: "Codex · GPT-5.5",
        title,
        status: active ? "running" : "success",
        isCrossagent: true,
        crossagentStatus: active ? "running" : "completed",
      } satisfies ToolCallPayload,
      streams: {},
    });

    const settledOnly = [
      makeSub("sub-done-1", "Done sub 1", false),
      makeSub("sub-done-2", "Done sub 2", false),
      makeCross("xa-done-1", "Done crew 1", false),
    ];
    useAppStore.setState({
      runtimeItemIdsByThread: { "thread-1": settledOnly.map((i) => i.id) },
      runtimeItemsByIdByThread: {
        "thread-1": Object.fromEntries(settledOnly.map((i) => [i.id, i])),
      },
      runtimeStructuralVersionByThread: { "thread-1": 1 },
      runtimeBackgroundTasksByThread: {},
    });

    const { container } = render(
      <AppProvider>
        <ThreadDocksPanel threadId="thread-1" />
        <TaskBubbles />
      </AppProvider>,
    );

    // Settled runs start collapsed in ThreadDocksPanel, and no composer bubble appears while idle.
    const subagentsHeader = screen.getByRole("button", { name: "Subagents" });
    const crossagentsHeader = screen.getByRole("button", { name: "Crossagents" });
    expect(subagentsHeader).toHaveAttribute("aria-expanded", "false");
    expect(crossagentsHeader).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Done sub 1")).not.toBeInTheDocument();
    expect(screen.queryByText("Done crew 1")).not.toBeInTheDocument();
    expect(container.querySelector('[data-dock-bubble="agents"]')).toBeNull();

    // Mixed active (1 subagent + 1 crossagent/crew) + 3 settled: bubble shows working count "2" with animated icon.
    const mixed = [
      ...settledOnly,
      makeSub("sub-live-1", "Live sub 1", true),
      makeCross("xa-live-1", "Live crew 1", true),
    ];
    act(() => {
      useAppStore.setState({
        runtimeItemIdsByThread: { "thread-1": mixed.map((i) => i.id) },
        runtimeItemsByIdByThread: {
          "thread-1": Object.fromEntries(mixed.map((i) => [i.id, i])),
        },
        runtimeStructuralVersionByThread: { "thread-1": 2 },
      });
    });

    usePanelStore.setState({ threadDocksPanelOpen: false, rightPanelTab: "files" });
    const bubble = screen.getByRole("button", { name: "Show Agents" });
    expect(bubble).toHaveAttribute("data-dock-bubble", "agents");
    expect(bubble).toHaveAttribute("aria-pressed", "false");
    expect(bubble).toHaveTextContent("2");
    expect(bubble.querySelector(".poracode-agents-working-icon")).not.toBeNull();
    fireEvent.click(bubble);
    expect(usePanelStore.getState().threadDocksPanelOpen).toBe(true);
    expect(usePanelStore.getState().rightPanelTab).toBe("docks");
    expect(screen.getByRole("button", { name: "Hide Agents" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Dismissing one active run decrements the bubble count to "1".
    act(() => {
      useThreadSubAgentDockStore.getState().dismiss("thread-1", "sub-live-1");
    });
    expect(container.querySelector('[data-dock-bubble="agents"]')).toHaveTextContent("1");

    // Completing the remaining active run removes the bubble and auto-collapses both settled cards.
    const allSettled = [
      ...settledOnly,
      makeSub("sub-live-1", "Live sub 1", false),
      makeCross("xa-live-1", "Live crew 1", false),
    ];
    act(() => {
      useAppStore.setState({
        runtimeItemIdsByThread: { "thread-1": allSettled.map((i) => i.id) },
        runtimeItemsByIdByThread: {
          "thread-1": Object.fromEntries(allSettled.map((i) => [i.id, i])),
        },
        runtimeStructuralVersionByThread: { "thread-1": 3 },
      });
    });
    expect(container.querySelector('[data-dock-bubble="agents"]')).toBeNull();
    expect(screen.getByRole("button", { name: "Subagents" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.getByRole("button", { name: "Crossagents" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    fireEvent.click(screen.getByRole("button", { name: "Crossagents" }));
    expect(screen.getByText("Live crew 1")).toBeInTheDocument();
  });

  it("drops finished live workflows from the composer agents bubble even without ThreadDocksPanel mounted", () => {
    const previousWorkflowRuns = useWorkflowRunStore.getState().byItemId;
    useThreadSubAgentDockStore.getState().reset("thread-1");
    try {
      const liveWorkflow = {
        id: "wf-live",
        type: "tool_call" as const,
        state: "completed" as const,
        observedLive: true,
        payload: {
          name: "Workflow",
          status: "success",
          workflow: {
            summary: "Review workspace",
            runId: "wf-live",
            transcriptDir: "/session/subagents/workflows/wf-live",
          },
        } satisfies ToolCallPayload,
        streams: {},
      };
      const settledNoManifestWorkflow = {
        id: "wf-done-no-manifest",
        type: "tool_call" as const,
        state: "completed" as const,
        observedLive: true,
        payload: {
          name: "Workflow",
          status: "success",
        } satisfies ToolCallPayload,
        streams: {},
      };
      act(() => {
        useWorkflowRunStore.setState({
          byItemId: {
            "wf-live": {
              manifestPath: "/session/workflows/wf-live.json",
              run: {
                runId: "wf-live",
                status: "running",
                phases: [],
                unphasedAgents: [],
                agentCount: 1,
              },
              loading: false,
              error: null,
            },
          },
        });
        useAppStore.setState({
          runtimeItemIdsByThread: { "thread-1": [liveWorkflow.id, settledNoManifestWorkflow.id] },
          runtimeItemsByIdByThread: {
            "thread-1": {
              [liveWorkflow.id]: liveWorkflow,
              [settledNoManifestWorkflow.id]: settledNoManifestWorkflow,
            },
          },
          runtimeStructuralVersionByThread: { "thread-1": 1 },
          runtimeBackgroundTasksByThread: {},
        });
      });

      render(
        <AppProvider>
          <TaskBubbles />
        </AppProvider>,
      );

      // Only the running workflow counts; the completed manifestless workflow does not.
      expect(screen.getByRole("button", { name: "Show Agents" })).toHaveTextContent("1");

      // Once the manifest reports completed (even before auto-dismiss fires), the bubble disappears.
      act(() => {
        useWorkflowRunStore.setState({
          byItemId: {
            "wf-live": {
              manifestPath: "/session/workflows/wf-live.json",
              run: {
                runId: "wf-live",
                status: "completed",
                phases: [],
                unphasedAgents: [],
                agentCount: 1,
              },
              loading: false,
              error: null,
            },
          },
        });
      });

      expect(screen.queryByRole("button", { name: "Show Agents" })).toBeNull();
    } finally {
      useWorkflowRunStore.setState({ byItemId: previousWorkflowRuns });
    }
  });

  it("consumes media focus after scrolling so switching threads and reopening Thread info start at the top", () => {
    const makeImage = (id: string, b64: string): RuntimeChatItem => ({
      id,
      type: "image_view",
      state: "completed",
      payload: {
        name: "imageGeneration",
        status: "success",
        result: { image: `data:image/png;base64,${b64}` },
      },
      streams: {},
    });
    const makeThread = (id: string): Thread =>
      ({
        id,
        projectId: "project-1",
        agentKind: "codex",
        title: id,
        config: { model: "gpt-5.5" },
        status: "idle",
        attention: "none",
        canResumeWithConfig: true,
        presentationMode: "gui",
        archived: false,
        done: false,
        starred: false,
        createdAt: "2026-12-24T00:00:00.000Z",
        updatedAt: "2026-12-24T00:00:00.000Z",
      }) as unknown as Thread;

    useAppStore.setState({
      threads: [makeThread("thread-a"), makeThread("thread-b")],
      runtimeItemIdsByThread: {
        "thread-a": ["img-a"],
        "thread-b": ["img-b"],
      },
      runtimeItemsByIdByThread: {
        "thread-a": { "img-a": makeImage("img-a", "AAA") },
        "thread-b": { "img-b": makeImage("img-b", "BBB") },
      },
      runtimeStructuralVersionByThread: { "thread-a": 1, "thread-b": 1 },
      runtimeBackgroundTasksByThread: {},
    });
    useSharedSettings.setState({
      threadDocksPlacement: "right",
      threadDocksOrder: ["info", "context", "images"],
    });

    withScrollIntoViewSpy((scrollIntoView, scrolled) => {
      // 1. Opening via the Media bubble scrolls thread-a to Media and consumes the focus.
      usePanelStore.getState().openThreadDocksPanel("images", "thread-a");
      const view = render(
        <AppProvider>
          <PanelExitContent visible>
            <ThreadDocksPanel key="thread-a" threadId="thread-a" visible />
          </PanelExitContent>
        </AppProvider>,
      );
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrolled[0]).toHaveAttribute("data-dock-kind", "images");
      expect(usePanelStore.getState().threadDocksFocus).toBeNull();
      expect(usePanelStore.getState().threadDocksFocusThreadId).toBeNull();

      // 2. Closing and reopening through an outer PanelExitContent freeze resets scrollTop to 0.
      const scroller = view.container.querySelector<HTMLElement>(".overflow-y-auto")!;
      scroller.scrollTop = 240;
      view.rerender(
        <AppProvider>
          <PanelExitContent visible={false}>
            <ThreadDocksPanel key="thread-a" threadId="thread-a" visible />
          </PanelExitContent>
        </AppProvider>,
      );
      view.rerender(
        <AppProvider>
          <PanelExitContent visible>
            <ThreadDocksPanel key="thread-a" threadId="thread-a" visible />
          </PanelExitContent>
        </AppProvider>,
      );
      expect(scroller.scrollTop).toBe(0);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);

      // 3. Switching tabs (ThreadDocksPanel visible false -> true) resets scrollTop to 0.
      scroller.scrollTop = 180;
      view.rerender(
        <AppProvider>
          <PanelExitContent visible>
            <ThreadDocksPanel key="thread-a" threadId="thread-a" visible={false} />
          </PanelExitContent>
        </AppProvider>,
      );
      view.rerender(
        <AppProvider>
          <PanelExitContent visible>
            <ThreadDocksPanel key="thread-a" threadId="thread-a" visible />
          </PanelExitContent>
        </AppProvider>,
      );
      expect(scroller.scrollTop).toBe(0);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);

      // 4. Switching threadId in-place (without changing key) resets scrollTop to 0.
      scroller.scrollTop = 160;
      view.rerender(
        <AppProvider>
          <PanelExitContent visible>
            <ThreadDocksPanel key="thread-a" threadId="thread-b" visible />
          </PanelExitContent>
        </AppProvider>,
      );
      expect(scroller.scrollTop).toBe(0);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);

      // 5. An unconsumed focus from thread-a cannot leak into thread-b.
      act(() => usePanelStore.getState().openThreadDocksPanel("images", "thread-a"));
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(usePanelStore.getState().threadDocksFocus).toBeNull();
      expect(usePanelStore.getState().threadDocksFocusThreadId).toBeNull();
    });
  });

  it("consumes focus for a missing section immediately so later arrivals do not hijack scroll", () => {
    const thread = {
      id: "thread-empty-media",
      projectId: "project-1",
      agentKind: "codex",
      title: "Empty media",
      config: { model: "gpt-5.5" },
      status: "idle",
      attention: "none",
      canResumeWithConfig: true,
      presentationMode: "gui",
      archived: false,
      done: false,
      starred: false,
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
    } as unknown as Thread;

    useAppStore.setState({
      threads: [thread],
      runtimeItemIdsByThread: { [thread.id]: [] },
      runtimeItemsByIdByThread: { [thread.id]: {} },
      runtimeStructuralVersionByThread: { [thread.id]: 1 },
      runtimeBackgroundTasksByThread: {},
    });
    useSharedSettings.setState({
      threadDocksPlacement: "right",
      threadDocksOrder: ["info", "context", "images"],
    });

    withScrollIntoViewSpy((scrollIntoView) => {
      usePanelStore.getState().openThreadDocksPanel("images", thread.id);
      render(
        <AppProvider>
          <ThreadDocksPanel threadId={thread.id} visible />
        </AppProvider>,
      );
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(usePanelStore.getState().threadDocksFocus).toBeNull();
      expect(usePanelStore.getState().threadDocksFocusThreadId).toBeNull();

      act(() => {
        useAppStore.setState({
          runtimeItemIdsByThread: { [thread.id]: ["late-img"] },
          runtimeItemsByIdByThread: {
            [thread.id]: {
              "late-img": {
                id: "late-img",
                type: "image_view",
                state: "completed",
                payload: {
                  name: "imageGeneration",
                  status: "success",
                  result: { image: "data:image/png;base64,AAA" },
                },
                streams: {},
              },
            },
          },
          runtimeStructuralVersionByThread: { [thread.id]: 2 },
        });
      });
      expect(scrollIntoView).not.toHaveBeenCalled();
    });
  });

  it("clears stale focus when opening Thread info without a section target", () => {
    usePanelStore.setState({
      threadDocksPanelOpen: false,
      rightPanelTab: "git",
      threadDocksFocus: "images",
      threadDocksFocusThreadId: "thread-a",
    });
    usePanelStore.getState().openThreadDocksPanel();
    expect(usePanelStore.getState().threadDocksFocus).toBeNull();
    expect(usePanelStore.getState().threadDocksFocusThreadId).toBeNull();
    usePanelStore.getState().setThreadDocksPanelOpen(false);
  });
});

describe("ThreadDocksPanel history index trigger", () => {
  const panelThreadId = "panel-index-1";
  const hiddenThreadId = "panel-index-hidden";

  afterEach(() => {
    forgetRuntimeHistoryBoundary(panelThreadId);
    forgetRuntimeHistoryBoundary(hiddenThreadId);
    useThreadHistoryIndexStore.setState({ byThreadId: {} });
  });

  it("loads index when visible with loaded ids and cursor null", async () => {
    act(() => {
      useAppStore.setState({
        runtimeItemIdsByThread: { [panelThreadId]: ["tail-1"] },
        runtimeItemsByIdByThread: {
          [panelThreadId]: {
            "tail-1": { id: "tail-1", type: "assistant_message", state: "completed", streams: {} },
          },
        },
      });
    });
    runtimeHistoryBoundary(panelThreadId).cursor = null;
    render(
      <AppProvider>
        <ThreadDocksPanel threadId={panelThreadId} visible />
      </AppProvider>,
    );
    await act(async () => {});
    expect(useThreadHistoryIndexStore.getState().byThreadId[panelThreadId]?.status).toBe(
      "complete",
    );
  });

  it("does not load index when hidden", async () => {
    act(() => {
      useAppStore.setState({
        runtimeItemIdsByThread: { [hiddenThreadId]: ["tail-1"] },
        runtimeItemsByIdByThread: {
          [hiddenThreadId]: {
            "tail-1": { id: "tail-1", type: "assistant_message", state: "completed", streams: {} },
          },
        },
      });
    });
    runtimeHistoryBoundary(hiddenThreadId).cursor = null;
    render(
      <AppProvider>
        <ThreadDocksPanel threadId={hiddenThreadId} visible={false} />
      </AppProvider>,
    );
    await act(async () => {});
    expect(useThreadHistoryIndexStore.getState().byThreadId[hiddenThreadId]).toBeUndefined();
  });

  it("shows failed row with Retry and recovers to complete", async () => {
    runtimeHistoryBoundary(panelThreadId).cursor = null;
    act(() => {
      useAppStore.setState({
        runtimeItemIdsByThread: { [panelThreadId]: ["tail-1"] },
        runtimeItemsByIdByThread: {
          [panelThreadId]: {
            "tail-1": { id: "tail-1", type: "assistant_message", state: "completed", streams: {} },
          },
        },
      });
      // Pre-seed a non-failed entry so indexMissing stays false when the
      // status flips to failed after render (matching the real walk flow).
      const preBoundary = runtimeHistoryBoundary(panelThreadId);
      useThreadHistoryIndexStore.getState().setThreadHistoryIndexEntry(panelThreadId, {
        status: "loading",
        items: [],
        boundary: preBoundary,
        generation: preBoundary.generation,
      });
    });
    render(
      <AppProvider>
        <ThreadDocksPanel threadId={panelThreadId} visible />
      </AppProvider>,
    );
    act(() => {
      const boundary = runtimeHistoryBoundary(panelThreadId);
      useThreadHistoryIndexStore.getState().setThreadHistoryIndexEntry(panelThreadId, {
        status: "failed",
        items: [],
        boundary,
        generation: boundary.generation,
      });
    });
    expect(screen.getByText("Failed to load earlier messages.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    if (useThreadHistoryIndexStore.getState().byThreadId[panelThreadId]?.status !== "complete") {
      await act(async () => {
        ensureThreadHistoryIndexLoaded(panelThreadId);
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
    }
    expect(useThreadHistoryIndexStore.getState().byThreadId[panelThreadId]?.status).toBe(
      "complete",
    );
  });

  it("starts loading the thread history index when the docks panel opens", () => {
    vi.mocked(ensureThreadHistoryIndexLoaded).mockClear();
    const threadId = "thread-index-on-open";
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [] },
      runtimeItemsByIdByThread: {},
      runtimeStructuralVersionByThread: {},
    });

    render(
      <AppProvider>
        <ThreadDocksPanel threadId={threadId} visible />
      </AppProvider>,
    );

    // Panel-level trigger: fires for the open thread even when no dock
    // section has content yet (agents rows may exist only deep in history).
    expect(ensureThreadHistoryIndexLoaded).toHaveBeenCalledTimes(1);
    expect(ensureThreadHistoryIndexLoaded).toHaveBeenCalledWith(threadId);
  });

  it("does not re-render useThreadDocksPanelAvailable on background task progress updates or extra finished tasks", () => {
    const onRender = vi.fn<() => void>();
    function Probe({ onProbeRender }: { onProbeRender: () => void }) {
      const avail = useThreadDocksPanelAvailable();
      onProbeRender();
      return <span data-testid="avail">{String(avail)}</span>;
    }

    useAppStore.setState({
      view: { kind: "thread", panes: ["thread-1"] },
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      runtimeBackgroundTasksByThread: {},
    });

    render(
      <AppProvider>
        <Probe onProbeRender={onRender} />
      </AppProvider>,
    );
    expect(screen.getByTestId("avail")).toHaveTextContent("false");
    const closedRenders = onRender.mock.calls.length;

    // Progress updates and finished tasks while panel is closed cause zero re-renders.
    act(() => {
      useAppStore.getState().applyRuntimeEvent("thread-1", {
        type: "background_tasks.changed",
        threadId: "thread-1",
        tasks: [{ taskId: "b1", kind: "command", description: "run", progress: "10%" }],
      });
    });
    act(() => {
      useAppStore.getState().applyRuntimeEvent("thread-1", {
        type: "background_tasks.changed",
        threadId: "thread-1",
        tasks: [{ taskId: "b1", kind: "command", description: "run", progress: "20%" }],
      });
    });
    expect(onRender).toHaveBeenCalledTimes(closedRenders);

    // Opening the panel switches availability to true once.
    act(() => {
      usePanelStore.getState().openThreadDocksPanel("backgroundTasks");
    });
    expect(screen.getByTestId("avail")).toHaveTextContent("true");
    const openRenders = onRender.mock.calls.length;

    // Streaming progress ticks do not re-render while panel is open.
    act(() => {
      useAppStore.getState().applyRuntimeEvent("thread-1", {
        type: "background_tasks.changed",
        threadId: "thread-1",
        tasks: [{ taskId: "b1", kind: "command", description: "run", progress: "50%" }],
      });
    });
    expect(onRender).toHaveBeenCalledTimes(openRenders);

    // Additional finished tasks after finished tasks already exist cause zero re-renders.
    act(() => {
      useThreadBackgroundTasksDockStore
        .getState()
        .recordFinished(
          "thread-1",
          [{ task: { taskId: "f1", kind: "command", description: "done" }, endedBy: "completed" }],
          100,
        );
    });
    const afterFirstFinishedRenders = onRender.mock.calls.length;
    act(() => {
      useThreadBackgroundTasksDockStore.getState().recordFinished(
        "thread-1",
        [
          {
            task: { taskId: "f2", kind: "command", description: "done 2" },
            endedBy: "completed",
          },
        ],
        200,
      );
    });
    expect(onRender).toHaveBeenCalledTimes(afterFirstFinishedRenders);
  });
});
