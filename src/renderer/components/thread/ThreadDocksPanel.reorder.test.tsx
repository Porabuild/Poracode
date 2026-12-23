import type { ReactNode } from "react";
import type { DragEndEvent } from "@dnd-kit/react";
import { act, render } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { ToolCallPayload } from "@/shared/contracts";
import { AppProvider } from "@/renderer/components/ui/provider";
import { useAppStore } from "@/renderer/state/appStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useProviderUsageStore } from "@/renderer/state/providerUsageStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useThreadSubAgentDockStore } from "@/renderer/state/threadSubAgentDockStore";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import { ThreadDocksPanel } from "./ThreadDocksPanel";

const dnd = vi.hoisted(() => ({
  end: undefined as ((event: DragEndEvent) => void) | undefined,
}));

vi.mock("@dnd-kit/react", () => ({
  DragDropProvider: (props: { children: ReactNode; onDragEnd: (event: DragEndEvent) => void }) => {
    dnd.end = props.onDragEnd;
    return props.children;
  },
  KeyboardSensor: { configure: () => ({}) },
  PointerSensor: { configure: () => ({}) },
}));

vi.mock("@dnd-kit/react/sortable", () => ({
  isSortable: () => true,
  useSortable: () => ({ ref: () => {}, handleRef: () => {}, isDragging: false }),
}));

beforeEach(() => {
  dnd.end = undefined;
  useProviderUsageStore.setState({ snapshots: {} });
  usePanelStore.setState({ threadDocksPanelOpen: true, rightPanelTab: "docks" });
  useThreadSubAgentDockStore.setState({ dismissedByThread: {} });
});

it("reorders Crossagents ahead of Subagents via handleDragEnd without moving hidden dock slots", () => {
  const threadId = "thread-reorder";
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
  useAppStore.setState({
    threads: [],
    runtimeItemIdsByThread: { [threadId]: [subagent.id, crossagent.id] },
    runtimeItemsByIdByThread: {
      [threadId]: { [subagent.id]: subagent, [crossagent.id]: crossagent },
    },
    runtimeStructuralVersionByThread: { [threadId]: 1 },
    runtimeBackgroundTasksByThread: {},
  });
  // Legacy unnormalized 11-kind list with hidden docks around agents.
  useSharedSettings.setState({
    threadDocksPlacement: "right",
    threadDocksOrder: [
      "vision",
      "goal",
      "plan",
      "agents",
      "backgroundTasks",
      "images",
      "files",
      "artifacts",
      "info",
      "context",
      "usage",
    ],
  });

  const { container } = render(
    <AppProvider>
      <ThreadDocksPanel threadId={threadId} />
    </AppProvider>,
  );

  expect(
    [...container.querySelectorAll("[data-dock-kind]")].map((el) =>
      el.getAttribute("data-dock-kind"),
    ),
  ).toEqual(["agents", "crossagents"]);

  act(() => {
    dnd.end?.({
      canceled: false,
      operation: { source: { initialIndex: 1, index: 0 } },
    } as unknown as DragEndEvent);
  });

  expect(useSharedSettings.getState().threadDocksOrder).toEqual([
    "vision",
    "goal",
    "plan",
    "crossagents",
    "agents",
    "workflows",
    "backgroundTasks",
    "images",
    "files",
    "artifacts",
    "changes",
    "info",
    "context",
    "usage",
  ]);
  expect(
    [...container.querySelectorAll("[data-dock-kind]")].map((el) =>
      el.getAttribute("data-dock-kind"),
    ),
  ).toEqual(["crossagents", "agents"]);
});
