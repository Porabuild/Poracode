import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { toast } from "@heroui/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentStatus, Thread, ProjectLocation, ToolCallPayload } from "@/shared/contracts";
import { AppProvider } from "@/renderer/components/ui/provider";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { DeferredItemMarkdownInner } from "@/renderer/deferredFeatures";
import { PanelContentDeferredContext } from "@/renderer/components/layout/panelMotion";
import { useAppStore } from "@/renderer/state/appStore";
import { useAgentStatusesStore } from "@/renderer/state/agentStatusesStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useThreadSubAgentDockStore } from "@/renderer/state/threadSubAgentDockStore";
import { useThreadHistoryIndexStore } from "@/renderer/state/threadHistoryIndexStore";
import { runtimeHistoryBoundary } from "@/renderer/state/runtimeHistoryBoundary";
import type { RemoteImageReadiness } from "@/renderer/state/remoteServers/environmentSessions";
import { remoteImageRef } from "@/shared/remote";
import type { SubAgentSubscribePayload, SubAgentSubscribeResult } from "@/shared/ipc";
import { localImageCoordinatePath } from "@/shared/localImageRevision";
import { toLocalFileUrl } from "@/shared/promptContent";
import { MCP_APP_HOST_META_KEY } from "@/shared/contracts/mcpApps";
import { MCP_APP_MIME_TYPE } from "@/shared/mcpAppResources";
import type { ChatTimelineEntry } from "../../chatPaneSelectors";
import type { RuntimeChatItem } from "@/renderer/state/slices/runtimeEventSlice";
import { SubAgentContent, SubAgentHeaderText, SubAgentOpenController } from "./SubAgentOverlay";
import { ActiveSubAgentRow, ActiveSubAgentTile } from "./ActiveSubAgentTile";
import { partitionOlderDockRows } from "../../../ThreadDockUI";
import { byTextContent } from "@/renderer/testUtils/text";
import { registerProviderIcon } from "@/renderer/components/providers/ProviderIcon";
import { CodexStatusIcon } from "@/renderer/components/providers/codex/CodexStatusIcon";

// The dock row resolves provider icons through the same registry the app
// bootstrap populates; register the built-in Codex mark for these rows.
registerProviderIcon("codex", CodexStatusIcon);

const mockBridge = {
  subagentSubscribe:
    vi.fn<(payload: SubAgentSubscribePayload) => Promise<SubAgentSubscribeResult>>(),
  subagentUnsubscribe: vi.fn<(payload: SubAgentSubscribePayload) => Promise<void>>(),
};
const mockScrollToEnd = vi.hoisted(() => vi.fn<() => Promise<void>>());
const mockMcpAppCard = vi.hoisted(() => vi.fn<() => null>(() => null));

vi.mock("./McpAppCard", () => ({ McpAppCard: mockMcpAppCard }));

type MockLegendProps = {
  data: readonly ChatTimelineEntry[];
  keyExtractor: (item: ChatTimelineEntry, index: number) => string;
  renderItem: (input: { item: ChatTimelineEntry; index: number }) => React.ReactNode;
  ListHeaderComponent?: React.ReactNode;
  ListEmptyComponent?: React.ReactNode;
  ListFooterComponent?: React.ReactNode;
  className?: string;
  contentContainerClassName?: string;
  contentContainerStyle?: React.CSSProperties;
  style?: React.CSSProperties;
  onWheelCapture?: React.WheelEventHandler<HTMLDivElement>;
  onLoad?: () => void;
};

vi.mock("@legendapp/list/react", async () => {
  const React = await import("react");
  return {
    LegendList: React.forwardRef(function MockLegendList(
      props: MockLegendProps,
      forwardedRef: React.ForwardedRef<unknown>,
    ) {
      const scrollRef = React.useRef<HTMLDivElement>(null);
      const onLoadRef = React.useRef(props.onLoad);
      React.useImperativeHandle(forwardedRef, () => ({
        getScrollableNode: () => scrollRef.current,
        getState: () => ({
          sizes: new Map(),
          indexByKey: (key: string) => {
            const index = props.data.findIndex((entry) => entry.id === key);
            return index < 0 ? undefined : index;
          },
          listen: () => () => undefined,
        }),
        scrollToEnd: mockScrollToEnd,
      }));
      React.useLayoutEffect(() => {
        Object.defineProperty(scrollRef.current, "clientHeight", {
          configurable: true,
          value: 200,
        });
        onLoadRef.current?.();
      }, []);
      return (
        <div
          ref={scrollRef}
          className={props.className}
          style={props.style}
          data-poracode-chat-scroller="true"
          onWheelCapture={props.onWheelCapture}
        >
          <div
            className={`legend-list-content-container ${props.contentContainerClassName ?? ""}`}
            style={props.contentContainerStyle}
          >
            {props.ListHeaderComponent}
            {props.data.length === 0 ? props.ListEmptyComponent : null}
            {props.data.map((item, index) => (
              <React.Fragment key={props.keyExtractor(item, index)}>
                {props.renderItem({ item, index })}
              </React.Fragment>
            ))}
            {props.ListFooterComponent}
          </div>
        </div>
      );
    }),
  };
});

vi.mock("@/renderer/bridge", () => ({
  isRemoteSession: () => false,
  readBridge: () => mockBridge,
}));

const { loadOlderThreadRuntimeItemsMock } = vi.hoisted(() => ({
  loadOlderThreadRuntimeItemsMock: vi.fn<(threadId: string) => Promise<boolean>>(),
}));

vi.mock("@/renderer/state/chatRuntimePersister", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/renderer/state/chatRuntimePersister")>();
  return { ...actual, loadOlderThreadRuntimeItems: loadOlderThreadRuntimeItemsMock };
});

describe("SubAgentContent", () => {
  it("keeps the child subscription while hidden and catches up its retained transcript on reveal", async () => {
    await DeferredItemMarkdownInner.preload();
    const threadId = "retained-child";
    const parent = makeSubAgentItem("retained-parent");
    useAppStore.getState().hydrateThreadRuntimeItems(threadId, [
      parent,
      {
        id: "reply",
        parentItemId: parent.id,
        type: "assistant_message",
        state: "started",
        payload: { role: "assistant", content: [] },
        streams: { assistant_text: "Visible child response." },
      },
    ]);
    const view = render(
      <SubAgentContent
        threadId={threadId}
        parentItemId={parent.id}
        visible
        initialScrollRevealDelayMs={0}
      />,
    );
    await screen.findByText("Visible child response.");
    view.rerender(
      <SubAgentContent
        threadId={threadId}
        parentItemId={parent.id}
        visible={false}
        initialScrollRevealDelayMs={0}
      />,
    );
    await waitFor(() => expect(screen.getByText("Visible child response.")).not.toBeVisible());
    expect(mockBridge.subagentUnsubscribe).not.toHaveBeenCalled();
    act(() =>
      useAppStore.getState().applyRuntimeEvent(threadId, {
        type: "content.delta",
        threadId,
        itemId: "reply",
        stream: "assistant_text",
        delta: " Arrived while hidden.",
      }),
    );
    expect(screen.queryByText(/Arrived while hidden/)).toBeNull();
    view.rerender(
      <SubAgentContent
        threadId={threadId}
        parentItemId={parent.id}
        visible
        initialScrollRevealDelayMs={0}
      />,
    );
    await screen.findByText(/Arrived while hidden/);
    expect(mockBridge.subagentSubscribe).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(mockBridge.subagentUnsubscribe).toHaveBeenCalledTimes(1);
  });

  beforeEach(() => {
    mockMcpAppCard.mockClear();
    mockBridge.subagentSubscribe.mockReset().mockResolvedValue({ history: [] });
    mockBridge.subagentUnsubscribe.mockReset().mockResolvedValue(undefined);
    mockScrollToEnd.mockReset().mockResolvedValue(undefined);
    loadOlderThreadRuntimeItemsMock.mockReset().mockResolvedValue(false);
    useAppStore.setState({
      // The right-panel dock only renders for the focused thread; row opens
      // fence on it, so tests exercise the realistic focused-thread-1 view.
      view: { kind: "thread", panes: ["thread-1"] },
      focusedPaneId: "thread-1",
      runtimeItemIdsByThread: {},
      runtimeItemsByIdByThread: {},
      runtimeRequestsByThread: {},
      runtimeStructuralVersionByThread: {},
      runtimeHydrationStatus: {},
      openSubAgentByThread: {},
    });
    // Panel context survives store resets otherwise and leaks between tests.
    usePanelStore.setState({ subAgentPanelContext: null });
    // HeroUI toasts live in a global queue outside the RTL container.
    toast.clear();
    useThreadHistoryIndexStore.setState({ byThreadId: {} });
  });

  it("uses the shared compact panel chrome and content surface", async () => {
    // This case checks panel chrome once its real deferred renderer is ready.
    // The controlled history/Markdown gates below cover loading independently.
    await DeferredItemMarkdownInner.preload();
    const threadId = "thread-1";
    const parentItem = makeSubAgentItem("parent-1");

    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [parentItem.id] },
      runtimeItemsByIdByThread: {
        [threadId]: {
          [parentItem.id]: parentItem,
        },
      },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
      openSubAgentByThread: { [threadId]: parentItem.id },
    });

    render(
      <SubAgentContent
        threadId={threadId}
        parentItemId={parentItem.id}
        onClose={() => undefined}
      />,
    );

    const dialog = await screen.findByRole("region", {
      name: "Agent (rubber-duck): Critiquing opencode fix",
    });
    expect(dialog).toHaveClass("poracode-subagent-surface", "bg-[var(--content-background)]");
    expect(await within(dialog).findByText("Working…")).toBeInTheDocument();

    const heading = within(dialog).getByRole("heading", {
      name: "Agent (rubber-duck): Critiquing opencode fix",
    });
    const header = heading.parentElement?.parentElement;
    if (!(header instanceof HTMLDivElement)) {
      throw new Error("missing subagent overlay header");
    }

    expect(header).toHaveClass("px-2", "py-1", "gap-2");
    expect(header).not.toHaveClass("bg-[var(--composer-surface)]");

    const closeButton = within(dialog).getByRole("button", { name: "Close subagent" });
    expect(closeButton).toHaveClass("button--ghost", "size-6", "rounded-3xl", "text-muted/60");

    const icons = header.querySelectorAll("svg");
    expect(icons).toHaveLength(2);
    expect(icons[0]).toHaveClass("size-3.5");
    expect(icons[1]).toHaveClass("size-3.5");
  });

  it("reuses the main chat fade, sticky-bottom controls, and live elapsed footer", async () => {
    const threadId = "thread-1";
    const parentItem: RuntimeChatItem = {
      ...makeSubAgentItem("parent-1"),
      startedAt: Date.now() - 70_000,
    };

    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [parentItem.id] },
      runtimeItemsByIdByThread: {
        [threadId]: {
          [parentItem.id]: parentItem,
        },
      },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });

    const view = render(
      <SubAgentContent threadId={threadId} parentItemId={parentItem.id} hideHeader />,
    );

    expect(await screen.findByText("Working for 1m 10s")).toBeInTheDocument();
    await waitFor(() => expect(mockScrollToEnd).toHaveBeenCalled());
    const scroller = view.container.querySelector<HTMLElement>(
      '[data-poracode-chat-scroller="true"]',
    );
    expect(scroller).not.toBeNull();
    expect(scroller?.style.maskImage).toContain("var(--top-fade-size");
    expect(screen.queryByRole("button", { name: "Scroll to bottom" })).toBeNull();
    const scrollButton = view.container.querySelector('button[aria-label="Scroll to bottom"]');
    expect(scrollButton).toHaveClass("opacity-0");
    expect(scrollButton).toBeDisabled();

    Object.defineProperties(scroller!, {
      clientHeight: { configurable: true, value: 200 },
      scrollHeight: { configurable: true, value: 1_000 },
    });
    fireEvent.wheel(scroller!, { deltaY: -10 });
    scroller!.scrollTop = 100;
    fireEvent.scroll(scroller!);

    await waitFor(() => expect(scrollButton).toHaveClass("opacity-100"));
    mockScrollToEnd.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Scroll to bottom" }));
    await waitFor(() => expect(mockScrollToEnd).toHaveBeenCalled());
  });

  it("shows the frozen subagent duration after completion", async () => {
    const threadId = "thread-1";
    const startedAt = Date.now() - 75_000;
    const runningParent = makeSubAgentItem("parent-1");
    const parentItem: RuntimeChatItem = {
      ...runningParent,
      state: "completed",
      startedAt,
      completedAt: startedAt + 75_000,
      payload: { ...(runningParent.payload as ToolCallPayload), status: "success" },
    };

    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [parentItem.id] },
      runtimeItemsByIdByThread: {
        [threadId]: {
          [parentItem.id]: parentItem,
        },
      },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });

    render(<SubAgentContent threadId={threadId} parentItemId={parentItem.id} hideHeader />);

    expect(await screen.findByText("Worked for 1m 15s")).toBeInTheDocument();
  });

  it.each([undefined, "dev-spa-rework"])(
    "splits a Crossagent name and model selection into a two-line route header (title: %s)",
    (title) => {
      const threadId = "thread-1";
      const parentItem: RuntimeChatItem = {
        id: "parent-1",
        type: "tool_call",
        state: "started",
        payload: {
          name: "dev-spa-rework — Codex · 5.6 Sol · High · Fast",
          ...(title ? { title } : {}),
          status: "running",
          isCrossagent: true,
        } satisfies ToolCallPayload,
        streams: {},
      };
      useAppStore.setState({
        runtimeItemIdsByThread: { [threadId]: [parentItem.id] },
        runtimeItemsByIdByThread: { [threadId]: { [parentItem.id]: parentItem } },
        runtimeStructuralVersionByThread: { [threadId]: 1 },
      });

      render(<SubAgentHeaderText threadId={threadId} parentItemId={parentItem.id} />);

      expect(screen.getByText("Crossagent: dev-spa-rework")).toHaveClass("text-sm");
      expect(screen.getByText("Codex · 5.6 Sol · High · Fast")).toHaveClass(
        "text-[0.6875rem]",
        "text-muted",
      );
    },
  );

  function focusHeaderWithTitleWidth(scrollWidth: number) {
    const threadId = "thread-1";
    const parentItem: RuntimeChatItem = {
      id: "parent-1",
      type: "tool_call",
      state: "started",
      payload: {
        name: "dev-spa-rework — Codex · 5.6 Sol · High · Fast",
        status: "running",
        isCrossagent: true,
      } satisfies ToolCallPayload,
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [parentItem.id] },
      runtimeItemsByIdByThread: { [threadId]: { [parentItem.id]: parentItem } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
    render(<SubAgentHeaderText threadId={threadId} parentItemId={parentItem.id} compact />);
    const titleLine = screen.getByText("Crossagent: dev-spa-rework");
    vi.spyOn(titleLine, "scrollWidth", "get").mockReturnValue(scrollWidth);
    vi.spyOn(titleLine, "clientWidth", "get").mockReturnValue(100);
    act(() => titleLine.parentElement!.parentElement!.focus());
  }

  it("shows the full header in a tooltip when a line is truncated", async () => {
    focusHeaderWithTitleWidth(400);

    const tooltip = await screen.findByRole("tooltip", {}, { timeout: 2_000 });
    expect(within(tooltip).getByText("Crossagent: dev-spa-rework")).toBeInTheDocument();
    expect(within(tooltip).getByText("Codex · 5.6 Sol · High · Fast")).toHaveClass("text-muted");
  });

  it("keeps the header tooltip closed when nothing is truncated", async () => {
    focusHeaderWithTitleWidth(100);

    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("keeps a localized default header until the parent arrives", () => {
    render(<SubAgentHeaderText threadId="missing-thread" parentItemId="missing-parent" />);

    expect(screen.getByText("Subagent")).toBeInTheDocument();
  });

  it("can omit its internal header when the routed shell owns the title", async () => {
    const threadId = "thread-1";
    const parentItem = makeSubAgentItem("parent-1");
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [parentItem.id] },
      runtimeItemsByIdByThread: { [threadId]: { [parentItem.id]: parentItem } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });

    render(<SubAgentContent threadId={threadId} parentItemId={parentItem.id} hideHeader />);

    const region = await screen.findByRole("region", {
      name: "Agent (rubber-duck): Critiquing opencode fix",
    });
    expect(within(region).queryByRole("heading")).not.toBeInTheDocument();
    expect(await within(region).findByText("Working…")).toBeInTheDocument();
  });

  it("renders a clean composer row with a loader and no duplicate agent description", () => {
    const threadId = "thread-1";
    const parentItem: RuntimeChatItem = {
      id: "parent-1",
      type: "tool_call",
      state: "started",
      payload: {
        name: "spawnAgent",
        status: "running",
        isSubAgent: true,
        args: { description: "protocol specialist" },
        progress: {
          model: "gpt-5.6-sol",
          effort: "ultra",
          description: "protocol specialist",
          stepCount: 5,
        },
      } satisfies ToolCallPayload,
      streams: {},
    };

    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [parentItem.id] },
      runtimeItemsByIdByThread: { [threadId]: { [parentItem.id]: parentItem } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });

    const view = render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} />
      </AppProvider>,
    );

    const row = view.container.querySelector(".poracode-subagent-dock-row");
    expect(row).not.toBeNull();
    expect(
      row?.querySelector('[data-poracode-shimmer-text="Agent · protocol specialist"]'),
    ).toBeNull();
    expect(view.container).toHaveTextContent("Subagents");
    expect(screen.getByText("protocol specialist")).toBeInTheDocument();
    expect(row?.textContent).not.toContain("specialist·GPT");
    expect(row?.querySelector(".poracode-pixel-loader")).not.toBeNull();
    expect(row).toHaveClass("bg-accent/10");
  });

  it("renders Subagents and Crossagents in separate dock sections", () => {
    const threadId = "thread-1";
    const subagent = makeSubAgentItem("subagent-1");
    const crossagent: RuntimeChatItem = {
      id: "crossagent-1",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Codex · GPT-5.5",
        status: "running",
        isCrossagent: true,
      } satisfies ToolCallPayload,
      streams: {},
    };

    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [subagent.id, crossagent.id] },
      runtimeItemsByIdByThread: {
        [threadId]: { [subagent.id]: subagent, [crossagent.id]: crossagent },
      },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} />
      </AppProvider>,
    );

    expect(screen.getByText("Subagents")).toBeInTheDocument();
    expect(screen.getByText("Crossagents")).toBeInTheDocument();
    expect(screen.queryByText("Background tasks")).not.toBeInTheDocument();
    // Section headers no longer carry a whole-section dismiss action; rows
    // keep their own per-row remove buttons.
    expect(screen.queryByRole("button", { name: "Close subagents panel" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Close Crossagents panel" }),
    ).not.toBeInTheDocument();
    // Rows sit under the kind header, so they keep the bare label.
    expect(screen.getByText("Codex · GPT-5.5")).toBeInTheDocument();
    expect(screen.queryByText(/^Crossagent:/)).not.toBeInTheDocument();
  });

  it.each([undefined, "Review CEO deck"])(
    "splits a Crossagents row into name and muted route meta in the right panel (title: %s)",
    (title) => {
      const threadId = "thread-1";
      const crossagent: RuntimeChatItem = {
        id: "crossagent-1",
        type: "tool_call",
        state: "started",
        payload: {
          name: "Review CEO deck — Codex · GPT-5.5 · High",
          ...(title ? { title } : {}),
          status: "running",
          isCrossagent: true,
          progress: { stepCount: 50 },
        } satisfies ToolCallPayload,
        streams: {},
      };
      useAppStore.setState({
        runtimeItemIdsByThread: { [threadId]: [crossagent.id] },
        runtimeItemsByIdByThread: { [threadId]: { [crossagent.id]: crossagent } },
        runtimeStructuralVersionByThread: { [threadId]: 1 },
      });

      render(
        <AppProvider>
          <ActiveSubAgentTile threadId={threadId} placement="right" />
        </AppProvider>,
      );

      const primary = screen.getByText("Review CEO deck");
      const meta = screen.getByText("Codex · GPT-5.5 · High · 50 steps");
      expect(meta).toHaveClass("text-[0.6875rem]", "text-muted");
      // The name and the meta stack in one column, not one truncated line.
      expect(primary.parentElement).toBe(meta.parentElement);
      expect(primary.parentElement).toHaveClass("flex-col");
      expect(screen.queryByText(/^Review CEO deck —/)).not.toBeInTheDocument();
    },
  );

  it.each([
    {
      status: "running" as const,
      state: "started" as const,
      crossagentStatus: "running" as const,
      tone: "working",
      label: "running",
    },
    {
      status: "success" as const,
      state: "completed" as const,
      crossagentStatus: "completed" as const,
      tone: "done",
      label: "completed",
    },
    {
      status: "error" as const,
      state: "completed" as const,
      crossagentStatus: "failed" as const,
      tone: "error",
      label: "failed",
    },
    {
      status: "error" as const,
      state: "completed" as const,
      crossagentStatus: "cancelled" as const,
      tone: "inactive",
      label: "cancelled",
    },
  ])(
    "shows the delegated provider icon on a right-panel Crossagents row ($crossagentStatus)",
    ({ status, state, crossagentStatus, tone, label }) => {
      const threadId = "thread-1";
      const crossagent: RuntimeChatItem = {
        id: "crossagent-1",
        type: "tool_call",
        state,
        payload: {
          name: "Codex · GPT-5.5",
          title: "Review CEO deck",
          status,
          isCrossagent: true,
          crossagentStatus,
          crossagentProvider: "codex",
        } satisfies ToolCallPayload,
        streams: {},
      };
      useAppStore.setState({
        runtimeItemIdsByThread: { [threadId]: [crossagent.id] },
        runtimeItemsByIdByThread: { [threadId]: { [crossagent.id]: crossagent } },
        runtimeStructuralVersionByThread: { [threadId]: 1 },
      });

      // Completed runs leave the active dock, so the row renders directly.
      const view = render(
        <ActiveSubAgentRow
          threadId={threadId}
          itemId={crossagent.id}
          placement="right"
          alignWithCrewRows
        />,
      );

      const icon = view.container.querySelector(".poracode-provider-icon");
      expect(icon).toHaveClass(`poracode-provider-icon--${tone}`);
      const slot = icon?.closest('[role="img"]');
      expect(slot).toHaveAttribute("aria-label", label);
      // CrewMemberRow leading geometry: the 14px icon slot, no spacer.
      expect(slot).toHaveClass("size-3.5");
      expect(slot?.previousElementSibling).toBeNull();
      expect(view.container.querySelector(".poracode-pixel-loader")).toBeNull();
    },
  );

  it.each([
    { status: "running" as const, state: "started" as const, done: false },
    { status: "success" as const, state: "completed" as const, done: true },
  ])(
    "keeps the legacy status glyph on a Crossagents row persisted without a provider",
    ({ status, state, done }) => {
      const threadId = "thread-1";
      const crossagent: RuntimeChatItem = {
        id: "crossagent-1",
        type: "tool_call",
        state,
        payload: {
          name: "Codex · GPT-5.5",
          title: "Review CEO deck",
          status,
          isCrossagent: true,
          crossagentStatus: status === "running" ? "running" : "completed",
        } satisfies ToolCallPayload,
        streams: {},
      };
      useAppStore.setState({
        runtimeItemIdsByThread: { [threadId]: [crossagent.id] },
        runtimeItemsByIdByThread: { [threadId]: { [crossagent.id]: crossagent } },
        runtimeStructuralVersionByThread: { [threadId]: 1 },
      });

      const view = render(
        <ActiveSubAgentRow
          threadId={threadId}
          itemId={crossagent.id}
          placement="right"
          alignWithCrewRows
        />,
      );

      expect(view.container.querySelector(".poracode-provider-icon")).toBeNull();
      const slot = done
        ? view.container.querySelector('svg[aria-label="completed"]')
        : view.container.querySelector(".poracode-pixel-loader")?.parentElement;
      expect(slot).toHaveClass("size-3.5");
      expect(slot?.previousElementSibling).toBeNull();
    },
  );

  it("keeps the legacy leading glyph and title-only name outside the crew dock", () => {
    const threadId = "thread-1";
    const crossagent: RuntimeChatItem = {
      id: "crossagent-plain",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Codex · GPT-5.5",
        title: "Review CEO deck",
        status: "running",
        isCrossagent: true,
        crossagentStatus: "running",
        crossagentProvider: "codex",
      } satisfies ToolCallPayload,
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [crossagent.id] },
      runtimeItemsByIdByThread: { [threadId]: { [crossagent.id]: crossagent } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
    useAgentStatusesStore.setState({ agentStatuses: [] });

    // No alignWithCrewRows: a plain right-panel Crossagents row keeps the
    // legacy loader leading — no provider icon, no rich name.
    const view = render(
      <ActiveSubAgentRow threadId={threadId} itemId={crossagent.id} placement="right" />,
    );

    expect(view.container.querySelector(".poracode-provider-icon")).toBeNull();
    const slot = view.container.querySelector(".poracode-pixel-loader")?.parentElement;
    expect(slot).toHaveClass("size-3.5");
    expect(slot?.previousElementSibling).toBeNull();
    expect(view.container.querySelector(".w-2")).toBeNull();
    expect(screen.getByRole("button", { name: "Review CEO deck" })).toBeInTheDocument();
  });

  it("uses the configured external icon for an ACP-generic Crossagents provider", () => {
    const threadId = "thread-1";
    const crossagent: RuntimeChatItem = {
      id: "crossagent-acp",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Zed · GPT-5.5",
        title: "Review CEO deck",
        status: "running",
        isCrossagent: true,
        crossagentStatus: "running",
        crossagentProvider: "acp-generic:zed",
      } satisfies ToolCallPayload,
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [crossagent.id] },
      runtimeItemsByIdByThread: { [threadId]: { [crossagent.id]: crossagent } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
    useAgentStatusesStore.setState({
      agentStatuses: [
        {
          kind: "acp-generic:zed",
          label: "Zed",
          installed: true,
          authState: "unknown",
          icon: "https://example.com/zed.svg",
          capabilities: { models: [] },
        } as unknown as AgentStatus,
      ],
    });

    const view = render(
      <ActiveSubAgentRow
        threadId={threadId}
        itemId={crossagent.id}
        placement="right"
        alignWithCrewRows
        projectLocation={{ kind: "posix", path: "/repo" }}
      />,
    );

    const icon = view.container.querySelector(".poracode-provider-icon");
    expect(icon).toHaveClass("poracode-provider-icon--external");
    expect(icon).toHaveClass("poracode-provider-icon--working");
    expect(view.container.querySelector(".poracode-provider-icon__generic")).toBeNull();
    expect(view.container.querySelector(".poracode-provider-icon__mask")).not.toBeNull();
  });

  it("drops a paired host's poracode-local icon so the row falls back to the badge", () => {
    const threadId = "thread-1";
    const crossagent: RuntimeChatItem = {
      id: "crossagent-remote",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Zed · GPT-5.5",
        title: "Review CEO deck",
        status: "running",
        isCrossagent: true,
        crossagentStatus: "running",
        crossagentProvider: "acp-generic:zed",
      } satisfies ToolCallPayload,
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [crossagent.id] },
      runtimeItemsByIdByThread: { [threadId]: { [crossagent.id]: crossagent } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
    // The paired host reports a poracode-local:// icon that only resolves on
    // its own filesystem; the client must not paint it into a CSS mask.
    const { runtime } = useRemoteServersStore.getState();
    useRemoteServersStore.setState({
      runtime: {
        studio: {
          status: "online" as const,
          projects: [],
          threads: [],
          agentStatuses: {
            windows: [
              {
                kind: "acp-generic:zed",
                label: "Zed",
                installed: true,
                authState: "unknown",
                icon: "poracode-local://local/remote-host/zed.svg",
                capabilities: { models: [] },
              } as unknown as AgentStatus,
            ],
            wsl: [],
            updatedAt: "2026-12-07T00:00:00.000Z",
          },
        },
      },
    });
    try {
      const view = render(
        <ActiveSubAgentRow
          threadId={threadId}
          itemId={crossagent.id}
          placement="right"
          alignWithCrewRows
          projectLocation={{ kind: "posix", path: "/repo", remoteServerId: "studio" }}
        />,
      );

      const icon = view.container.querySelector(".poracode-provider-icon");
      expect(icon).toHaveClass("poracode-provider-icon--working");
      expect(icon).not.toHaveClass("poracode-provider-icon--external");
      expect(view.container.querySelector(".poracode-provider-icon__generic")).not.toBeNull();
      expect(view.container.querySelector(".poracode-provider-icon__mask")).toBeNull();
    } finally {
      useRemoteServersStore.setState({ runtime });
    }
  });

  it("keeps a managed host's poracode-local icon on the external mask", () => {
    const threadId = "thread-1";
    const crossagent: RuntimeChatItem = {
      id: "crossagent-local-icon",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Zed · GPT-5.5",
        title: "Review CEO deck",
        status: "running",
        isCrossagent: true,
        crossagentStatus: "running",
        crossagentProvider: "acp-generic:zed",
      } satisfies ToolCallPayload,
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [crossagent.id] },
      runtimeItemsByIdByThread: { [threadId]: { [crossagent.id]: crossagent } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
    useAgentStatusesStore.setState({
      agentStatuses: [
        {
          kind: "acp-generic:zed",
          label: "Zed",
          installed: true,
          authState: "unknown",
          icon: "poracode-local://local/C:/icons/zed.svg",
          capabilities: { models: [] },
        } as unknown as AgentStatus,
      ],
    });

    const view = render(
      <ActiveSubAgentRow
        threadId={threadId}
        itemId={crossagent.id}
        placement="right"
        alignWithCrewRows
        projectLocation={{ kind: "posix", path: "/repo" }}
      />,
    );

    const icon = view.container.querySelector(".poracode-provider-icon");
    expect(icon).toHaveClass("poracode-provider-icon--external");
    const mask = view.container.querySelector(".poracode-provider-icon__mask");
    expect(mask).not.toBeNull();
    expect(mask?.getAttribute("style")).toContain("poracode-local://");
  });

  it("keeps the registered provider icon when the host status carries no external icon", () => {
    const threadId = "thread-1";
    const crossagent: RuntimeChatItem = {
      id: "crossagent-codex",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Codex · GPT-5.5",
        title: "Review CEO deck",
        status: "running",
        isCrossagent: true,
        crossagentStatus: "running",
        crossagentProvider: "codex",
      } satisfies ToolCallPayload,
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [crossagent.id] },
      runtimeItemsByIdByThread: { [threadId]: { [crossagent.id]: crossagent } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
    useAgentStatusesStore.setState({ agentStatuses: [] });

    const view = render(
      <ActiveSubAgentRow
        threadId={threadId}
        itemId={crossagent.id}
        placement="right"
        alignWithCrewRows
        projectLocation={{ kind: "posix", path: "/repo" }}
      />,
    );

    const icon = view.container.querySelector(".poracode-provider-icon");
    expect(icon).toHaveClass("poracode-codex-icon");
    expect(icon).not.toHaveClass("poracode-provider-icon--external");
    expect(view.container.querySelector(".poracode-provider-icon__generic")).toBeNull();
  });

  it("names the right-panel Crossagents row button with provider, title, meta, and status", () => {
    const threadId = "thread-1";
    const crossagent: RuntimeChatItem = {
      id: "crossagent-named",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Zed · GPT-5.5",
        title: "Review optimized query",
        status: "running",
        isCrossagent: true,
        crossagentStatus: "running",
        crossagentProvider: "acp-generic:zed",
        progress: { stepCount: 5 },
      } satisfies ToolCallPayload,
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [crossagent.id] },
      runtimeItemsByIdByThread: { [threadId]: { [crossagent.id]: crossagent } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
    render(
      <ActiveSubAgentRow
        threadId={threadId}
        itemId={crossagent.id}
        placement="right"
        alignWithCrewRows
        projectLocation={{ kind: "posix", path: "/repo" }}
      />,
    );

    const button = screen.getByRole("button", {
      name: "Review optimized query · zed · GPT-5.5 · 5 steps · running",
    });
    // The visible tooltip keeps the plain row title.
    expect(button).toHaveAttribute("title", "Review optimized query");
  });

  it("keeps the provider driver in the row name when a profile status is unavailable", () => {
    const threadId = "thread-1";
    const crossagent: RuntimeChatItem = {
      id: "crossagent-profile-fallback",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Inspect diff — Sonnet",
        title: "Inspect diff",
        status: "running",
        isCrossagent: true,
        crossagentStatus: "running",
        crossagentProvider: "claude:work",
      } satisfies ToolCallPayload,
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [crossagent.id] },
      runtimeItemsByIdByThread: { [threadId]: { [crossagent.id]: crossagent } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });

    render(
      <ActiveSubAgentRow
        threadId={threadId}
        itemId={crossagent.id}
        placement="right"
        alignWithCrewRows
        projectLocation={{ kind: "posix", path: "/repo" }}
      />,
    );

    expect(
      screen.getByRole("button", {
        name: "Inspect diff · Claude Code work · Sonnet · 0 steps · running",
      }),
    ).toBeInTheDocument();
  });

  it("does not repeat the provider in the row name when the route meta already carries it", () => {
    const threadId = "thread-1";
    const crossagent: RuntimeChatItem = {
      id: "crossagent-dedup",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Triage crash — Codex · GPT-5.5",
        title: "Triage crash",
        status: "running",
        isCrossagent: true,
        crossagentStatus: "running",
        crossagentProvider: "codex",
        progress: { stepCount: 3 },
      } satisfies ToolCallPayload,
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [crossagent.id] },
      runtimeItemsByIdByThread: { [threadId]: { [crossagent.id]: crossagent } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
    useAgentStatusesStore.setState({
      agentStatuses: [
        {
          kind: "codex",
          label: "Codex",
          installed: true,
          authState: "unknown",
          capabilities: { models: [] },
        } as unknown as AgentStatus,
      ],
    });

    render(
      <ActiveSubAgentRow
        threadId={threadId}
        itemId={crossagent.id}
        placement="right"
        alignWithCrewRows
        projectLocation={{ kind: "posix", path: "/repo" }}
      />,
    );

    // "Codex" already leads the route meta, so the name must not double it.
    const button = screen.getByRole("button", {
      name: "Triage crash · Codex · GPT-5.5 · 3 steps · running",
    });
    expect(button).toHaveAttribute("title", "Triage crash");
  });

  it("shows subagent type and model as the second line in the right panel", () => {
    const threadId = "thread-1";
    const parentItem: RuntimeChatItem = {
      id: "parent-1",
      type: "tool_call",
      state: "started",
      payload: {
        name: "spawnAgent",
        status: "running",
        isSubAgent: true,
        args: { description: "protocol specialist", subagent_type: "Explore" },
        progress: { model: "gpt-5.6-sol", effort: "ultra", stepCount: 5 },
      } satisfies ToolCallPayload,
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [parentItem.id] },
      runtimeItemsByIdByThread: { [threadId]: { [parentItem.id]: parentItem } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );

    expect(screen.getByText("protocol specialist")).toBeInTheDocument();
    expect(screen.getByText("Explore · GPT 5.6 Sol · Ultra · 5 steps")).toHaveClass(
      "text-[0.6875rem]",
      "text-muted",
    );
  });

  it("keeps Crossagents rows on one line in the composer", () => {
    const threadId = "thread-1";
    const crossagent: RuntimeChatItem = {
      id: "crossagent-1",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Review CEO deck — Codex · GPT-5.5 · High",
        status: "running",
        isCrossagent: true,
        progress: { stepCount: 50 },
      } satisfies ToolCallPayload,
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [crossagent.id] },
      runtimeItemsByIdByThread: { [threadId]: { [crossagent.id]: crossagent } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="composer" />
      </AppProvider>,
    );

    expect(screen.getByText("Review CEO deck — Codex · GPT-5.5 · High")).toBeInTheDocument();
    expect(screen.queryByText("Codex · GPT-5.5 · High · 50 steps")).not.toBeInTheDocument();
  });

  it("prefixes a role run in the composer placement", () => {
    const threadId = "thread-crew";
    const crewBinding = {
      version: 1 as const,
      policy: "crew-only" as const,
      roles: [
        {
          id: "builder",
          label: "Builder",
          selection: { agentKind: "codex", model: "gpt-5.5" },
        },
      ],
    };
    const run: RuntimeChatItem = {
      id: "crossagent-builder",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Codex · GPT-5.5",
        title: "Review CEO deck",
        status: "running",
        isCrossagent: true,
        subAgentType: "Builder",
      } satisfies ToolCallPayload,
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [run.id] },
      runtimeItemsByIdByThread: { [threadId]: { [run.id]: run } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="composer" crewBinding={crewBinding} />
      </AppProvider>,
    );
    expect(screen.getByText("Builder: Review CEO deck")).toBeInTheDocument();
  });

  it("shows only the task title for a matched crew run in the right panel", () => {
    const threadId = "thread-crew";
    const crewBinding = {
      version: 1 as const,
      policy: "crew-only" as const,
      roles: [
        {
          id: "builder",
          label: "Builder",
          selection: { agentKind: "codex", model: "gpt-5.5" },
        },
      ],
    };
    const run: RuntimeChatItem = {
      id: "crossagent-builder",
      type: "tool_call",
      state: "started",
      payload: {
        name: "Codex · GPT-5.5 · High",
        progress: { stepCount: 39 },
        title: "Review CEO deck",
        status: "running",
        isCrossagent: true,
        subAgentType: "Builder",
      } satisfies ToolCallPayload,
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [run.id] },
      runtimeItemsByIdByThread: { [threadId]: { [run.id]: run } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
    render(
      <AppProvider>
        <ActiveSubAgentTile
          threadId={threadId}
          placement="right"
          crewBinding={crewBinding}
          thread={
            {
              id: threadId,
              agentKind: "codex",
              config: { model: "gpt-5.5", crew: crewBinding },
            } as Thread
          }
        />
      </AppProvider>,
    );
    expect(screen.getByText("Review CEO deck")).toBeInTheDocument();
    expect(screen.queryByText(/39 steps/)).not.toBeInTheDocument();
    expect(screen.queryByText("Codex · GPT-5.5 · High")).not.toBeInTheDocument();
  });

  function makeSettledSubAgentItem(
    id: string,
    description: string,
    failed = false,
  ): RuntimeChatItem {
    return {
      id,
      type: "tool_call",
      state: "completed",
      payload: {
        name: "Task",
        status: failed ? "error" : "success",
        args: { description, subagent_type: "Explore" },
      } satisfies ToolCallPayload,
      streams: {},
    };
  }

  function seedRuntimeItems(threadId: string, items: RuntimeChatItem[]) {
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: items.map((item) => item.id) },
      runtimeItemsByIdByThread: {
        [threadId]: Object.fromEntries(items.map((item) => [item.id, item])),
      },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
  }

  function seedHistoryIndexEntry(
    threadId: string,
    items: RuntimeChatItem[],
    options?: { staleGeneration?: boolean },
  ) {
    const boundary = runtimeHistoryBoundary(threadId);
    useThreadHistoryIndexStore.getState().setThreadHistoryIndexEntry(threadId, {
      status: "complete",
      items,
      boundary,
      generation: options?.staleGeneration ? {} : boundary.generation,
    });
  }

  function makeLiveSubAgentItem(id: string, description: string): RuntimeChatItem {
    return {
      id,
      type: "tool_call",
      state: "started",
      payload: {
        name: "Task",
        status: "running",
        args: { description, subagent_type: "Explore" },
      } satisfies ToolCallPayload,
      streams: {},
    };
  }

  it("starts collapsed for settled runs when idle, shows them inline on expand, and keeps settled runs under collapsed Older while active", () => {
    const threadId = "thread-1";
    const settled = makeSettledSubAgentItem("sub:settled-1", "Audit the dock");
    seedRuntimeItems(threadId, [settled]);
    useThreadSubAgentDockStore.getState().reset(threadId);

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );

    // No active rows: card starts collapsed to save vertical space.
    const header = screen.getByRole("button", { name: "Subagents" });
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(header).toHaveTextContent("1");
    expect(screen.queryByText("Audit the dock")).not.toBeInTheDocument();

    // Expanding reveals <= 4 settled runs inline with no disclosure.
    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByRole("button", { name: /^(Older|More)/ })).not.toBeInTheDocument();
    const inlineRow = screen.getByRole("button", {
      name: "Audit the dock · Explore · completed",
    });
    expect(inlineRow).toBeInTheDocument();

    // Once a live run arrives, settled runs fold behind the collapsed Older disclosure.
    act(() => {
      seedRuntimeItems(threadId, [settled, makeLiveSubAgentItem("sub:live", "Live task")]);
    });

    const older = screen.getByRole("button", { name: /Older/ });
    expect(older).toHaveAttribute("aria-expanded", "false");
    // The controlled list only mounts while expanded, so the disclosure
    // carries no dangling aria-controls reference while collapsed.
    expect(older).not.toHaveAttribute("aria-controls");
    expect(screen.queryByText("Audit the dock")).not.toBeInTheDocument();

    fireEvent.click(older);
    expect(older).toHaveAttribute("aria-expanded", "true");
    const contentId = older.getAttribute("aria-controls");
    expect(contentId).toBeTruthy();
    expect(document.getElementById(contentId!)).not.toBeNull();
    const row = screen.getByRole("button", {
      name: "Audit the dock · Explore · completed",
    });
    fireEvent.click(row);
    expect(usePanelStore.getState().subAgentPanelContext?.parentItemId).toBe(settled.id);
  });

  it("shows up to 4 most recent settled runs inline when idle and folds the rest under More", () => {
    const threadId = "thread-1";
    seedRuntimeItems(threadId, [
      makeSettledSubAgentItem("sub:1", "First run"),
      makeSettledSubAgentItem("sub:2", "Second run"),
      makeSettledSubAgentItem("sub:3", "Third run"),
      makeSettledSubAgentItem("sub:4", "Fourth run"),
      makeSettledSubAgentItem("sub:5", "Fifth run"),
      makeSettledSubAgentItem("sub:6", "Sixth run"),
    ]);
    useThreadSubAgentDockStore.getState().reset(threadId);

    const { container } = render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );

    // Header badge reflects all 6 settled runs and starts collapsed.
    const header = screen.getByRole("button", { name: "Subagents" });
    expect(header).toHaveTextContent("6");
    expect(header).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(header);

    // 4 newest runs are visible inline (newest-first).
    const inlineButtons = [...container.querySelectorAll("ul button.poracode-subagent-dock-row")];
    expect(inlineButtons.map((b) => b.getAttribute("aria-label"))).toEqual([
      "Sixth run · Explore · completed",
      "Fifth run · Explore · completed",
      "Fourth run · Explore · completed",
      "Third run · Explore · completed",
    ]);
    expect(screen.queryByText("Second run")).not.toBeInTheDocument();
    expect(screen.queryByText("First run")).not.toBeInTheDocument();

    const more = screen.getByRole("button", { name: "More, 2 runs" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(more).not.toHaveAttribute("aria-controls");
    expect(screen.queryByRole("button", { name: /Older/ })).not.toBeInTheDocument();

    fireEvent.click(more);
    expect(more).toHaveAttribute("aria-expanded", "true");
    const contentId = more.getAttribute("aria-controls");
    expect(contentId).toBeTruthy();
    expect(document.getElementById(contentId!)).not.toBeNull();
    expect(
      screen.getByRole("button", { name: "Second run · Explore · completed" }),
    ).toBeInTheDocument();
    const firstRow = screen.getByRole("button", { name: "First run · Explore · completed" });
    fireEvent.click(firstRow);
    expect(usePanelStore.getState().subAgentPanelContext?.parentItemId).toBe("sub:1");
  });

  it("shows all 4 settled runs inline with no disclosure when exactly 4 exist", () => {
    const threadId = "thread-1";
    seedRuntimeItems(threadId, [
      makeSettledSubAgentItem("sub:1", "First run"),
      makeSettledSubAgentItem("sub:2", "Second run"),
      makeSettledSubAgentItem("sub:3", "Third run"),
      makeSettledSubAgentItem("sub:4", "Fourth run"),
    ]);
    useThreadSubAgentDockStore.getState().reset(threadId);

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Subagents" }));
    expect(screen.getByText("Fourth run")).toBeInTheDocument();
    expect(screen.getByText("Third run")).toBeInTheDocument();
    expect(screen.getByText("Second run")).toBeInTheDocument();
    expect(screen.getByText("First run")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(Older|More)/ })).not.toBeInTheDocument();
  });

  it("scopes the idle More failure whisper strictly to the hidden slice", () => {
    const threadId = "thread-1";

    // Only an inline run failed; hidden older runs succeeded -> no failure whisper on More.
    seedRuntimeItems(threadId, [
      makeSettledSubAgentItem("sub:1", "First ok"),
      makeSettledSubAgentItem("sub:2", "Second ok"),
      makeSettledSubAgentItem("sub:3", "Third ok"),
      makeSettledSubAgentItem("sub:4", "Fourth ok"),
      makeSettledSubAgentItem("sub:5", "Fifth failed", true),
      makeSettledSubAgentItem("sub:6", "Sixth ok"),
    ]);
    useThreadSubAgentDockStore.getState().reset(threadId);

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Subagents" }));
    const moreNoWhisper = screen.getByRole("button", { name: "More, 2 runs" });
    expect(moreNoWhisper.querySelector("span[class*='text-danger']")).toBeNull();

    // Both an inline run and 1 hidden run failed -> whisper announces 1 failed (hidden only).
    act(() => {
      seedRuntimeItems(threadId, [
        makeSettledSubAgentItem("sub:1", "First ok"),
        makeSettledSubAgentItem("sub:2", "Second failed", true),
        makeSettledSubAgentItem("sub:3", "Third ok"),
        makeSettledSubAgentItem("sub:4", "Fourth ok"),
        makeSettledSubAgentItem("sub:5", "Fifth failed", true),
        makeSettledSubAgentItem("sub:6", "Sixth ok"),
      ]);
    });

    const moreWithWhisper = screen.getByRole("button", { name: "More, 2 runs, 1 failed" });
    const whisper = moreWithWhisper.querySelector("span[class*='text-danger']");
    expect(whisper).not.toBeNull();
    expect(whisper).toHaveTextContent("1");
  });

  it("promotes the 5th settled run inline when a top-4 run is dismissed", () => {
    const threadId = "thread-1";
    seedRuntimeItems(threadId, [
      makeSettledSubAgentItem("sub:1", "Oldest fifth"),
      makeSettledSubAgentItem("sub:2", "Fourth run"),
      makeSettledSubAgentItem("sub:3", "Third run"),
      makeSettledSubAgentItem("sub:4", "Second run"),
      makeSettledSubAgentItem("sub:5", "Newest run"),
    ]);
    useThreadSubAgentDockStore.getState().reset(threadId);

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Subagents" }));
    expect(screen.queryByText("Oldest fifth")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "More, 1 run" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Remove Newest run from panel" }));

    expect(screen.queryByText("Newest run")).not.toBeInTheDocument();
    expect(screen.getByText("Oldest fifth")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(Older|More)/ })).not.toBeInTheDocument();
  });

  it("auto-expands when a live run starts, stays expanded until the last finishes, then auto-collapses and resurfaces 4 newest on expand", () => {
    const threadId = "thread-1";
    const base = [
      makeSettledSubAgentItem("sub:1", "First run"),
      makeSettledSubAgentItem("sub:2", "Second run"),
      makeSettledSubAgentItem("sub:3", "Third run"),
      makeSettledSubAgentItem("sub:4", "Fourth run"),
      makeSettledSubAgentItem("sub:5", "Fifth run"),
    ];
    seedRuntimeItems(threadId, base);
    useThreadSubAgentDockStore.getState().reset(threadId);

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );

    // Starts collapsed while idle; expand the card and More to verify switching to active ("older") resets it.
    const header = screen.getByRole("button", { name: "Subagents" });
    expect(header).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(header);
    fireEvent.click(screen.getByRole("button", { name: "More, 1 run" }));
    expect(screen.getByText("First run")).toBeInTheDocument();

    // Start two live runs: all 5 settled runs collapse behind Older and card stays expanded.
    act(() => {
      seedRuntimeItems(threadId, [
        ...base,
        makeLiveSubAgentItem("sub:6", "Live task A"),
        makeLiveSubAgentItem("sub:7", "Live task B"),
      ]);
    });

    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Live task A")).toBeInTheDocument();
    expect(screen.getByText("Live task B")).toBeInTheDocument();
    expect(screen.queryByText("Fifth run")).not.toBeInTheDocument();
    expect(screen.queryByText("First run")).not.toBeInTheDocument();
    const older = screen.getByRole("button", { name: "Older, 5 runs" });
    expect(older).toHaveAttribute("aria-expanded", "false");

    // Complete one of the two live runs: card remains expanded while the second is still running.
    act(() => {
      seedRuntimeItems(threadId, [
        ...base,
        makeSettledSubAgentItem("sub:6", "Sixth run"),
        makeLiveSubAgentItem("sub:7", "Live task B"),
      ]);
    });
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Live task B")).toBeInTheDocument();

    // Complete the last live run: card auto-collapses so settled runs don't take vertical space.
    act(() => {
      seedRuntimeItems(threadId, [
        ...base,
        makeSettledSubAgentItem("sub:6", "Sixth run"),
        makeSettledSubAgentItem("sub:7", "Seventh run"),
      ]);
    });
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(header).toHaveTextContent("7");
    expect(screen.queryByText("Seventh run")).not.toBeInTheDocument();

    // Expanding after settle shows newest 4 inline and oldest 3 under collapsed More.
    fireEvent.click(header);
    expect(screen.getByText("Seventh run")).toBeInTheDocument();
    expect(screen.getByText("Sixth run")).toBeInTheDocument();
    expect(screen.getByText("Fifth run")).toBeInTheDocument();
    expect(screen.getByText("Fourth run")).toBeInTheDocument();
    expect(screen.queryByText("Third run")).not.toBeInTheDocument();
    expect(screen.queryByText("First run")).not.toBeInTheDocument();
    const more = screen.getByRole("button", { name: "More, 3 runs" });
    expect(more).toHaveAttribute("aria-expanded", "false");

    // Starting a new live run from the collapsed idle card auto-expands it again.
    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "false");
    act(() => {
      seedRuntimeItems(threadId, [
        ...base,
        makeSettledSubAgentItem("sub:6", "Sixth run"),
        makeSettledSubAgentItem("sub:7", "Seventh run"),
        makeLiveSubAgentItem("sub:8", "Fresh live run"),
      ]);
    });
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Fresh live run")).toBeInTheDocument();
  });

  it("resets idle subagent expansion when switching to another thread", () => {
    const first = makeSettledSubAgentItem("sub:1", "Thread 1 settled");
    const second = makeSettledSubAgentItem("sub:2", "Thread 2 settled");
    useAppStore.setState({
      runtimeItemIdsByThread: { "thread-1": [first.id], "thread-2": [second.id] },
      runtimeItemsByIdByThread: {
        "thread-1": { [first.id]: first },
        "thread-2": { [second.id]: second },
      },
      runtimeStructuralVersionByThread: { "thread-1": 1, "thread-2": 1 },
    });
    useThreadSubAgentDockStore.getState().reset("thread-1");
    useThreadSubAgentDockStore.getState().reset("thread-2");

    const { rerender } = render(
      <AppProvider>
        <ActiveSubAgentTile threadId="thread-1" placement="right" />
      </AppProvider>,
    );

    const header = screen.getByRole("button", { name: "Subagents" });
    expect(header).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Thread 1 settled")).toBeInTheDocument();

    rerender(
      <AppProvider>
        <ActiveSubAgentTile threadId="thread-2" placement="right" />
      </AppProvider>,
    );

    const threadTwoHeader = screen.getByRole("button", { name: "Subagents" });
    expect(threadTwoHeader).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Thread 2 settled")).not.toBeInTheDocument();
  });

  it("partitions settled agent rows consistently across idle and active states", () => {
    const partition = (hasActive: boolean, ids: readonly string[], failed: readonly boolean[]) =>
      partitionOlderDockRows(hasActive, ids, (_, index) => Boolean(failed[index]));

    expect(partition(false, [], [])).toEqual({
      inlineItems: [],
      hiddenItems: [],
      hiddenFailedCount: 0,
      disclosureVariant: "more",
    });
    expect(partition(false, ["a"], [true])).toEqual({
      inlineItems: ["a"],
      hiddenItems: [],
      hiddenFailedCount: 0,
      disclosureVariant: "more",
    });
    expect(partition(false, ["a", "b", "c", "d"], [true, false, true, false])).toEqual({
      inlineItems: ["a", "b", "c", "d"],
      hiddenItems: [],
      hiddenFailedCount: 0,
      disclosureVariant: "more",
    });
    expect(
      partition(false, ["a", "b", "c", "d", "e", "f"], [true, false, false, false, false, true]),
    ).toEqual({
      inlineItems: ["a", "b", "c", "d"],
      hiddenItems: ["e", "f"],
      hiddenFailedCount: 1,
      disclosureVariant: "more",
    });
    expect(partition(true, ["a", "b"], [true, false])).toEqual({
      inlineItems: [],
      hiddenItems: ["a", "b"],
      hiddenFailedCount: 1,
      disclosureVariant: "older",
    });
  });

  it("shows the collapsed failure whisper on an older-only card header and hides it when expanded", () => {
    const threadId = "thread-1";
    seedRuntimeItems(threadId, [
      makeSettledSubAgentItem("sub:settled-1", "Audit the dock"),
      {
        id: "sub:settled-2",
        type: "tool_call",
        state: "completed",
        payload: {
          name: "Task",
          status: "error",
          args: { description: "Fix flaky test", subagent_type: "Explore" },
        } satisfies ToolCallPayload,
        streams: {},
      },
      {
        id: "sub:settled-3",
        type: "tool_call",
        state: "completed",
        payload: {
          name: "Task",
          status: "error",
          subAgentStatus: "cancelled",
          args: { description: "Paused migration", subagent_type: "Explore" },
        } satisfies ToolCallPayload,
        streams: {},
      },
    ]);
    useThreadSubAgentDockStore.getState().reset(threadId);
    const { container } = render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );

    const header = screen.getByRole("button", { name: "Subagents" });
    expect(header).toHaveAttribute("aria-expanded", "false");
    // Older-only cards start collapsed with the failure whisper visible immediately:
    // icon + visible count stay compact while sr-only text contributes "1 failed"
    // to the header's accessible description.
    const whisper = header.querySelector("span[class*='text-danger']");
    expect(whisper).not.toBeNull();
    expect(whisper?.querySelector("span[aria-hidden='true']")).toHaveTextContent("1");
    expect(header).toHaveAccessibleDescription(/1 failed/);

    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(header.querySelector("span[class*='text-danger']")).toBeNull();

    // Variant-A glyph mapping on the settled rows: failed keeps full danger,
    // cancelled drops to the soft glyph tone.
    expect(container.querySelector('svg[aria-label="failed"]')).toHaveClass("text-danger");
    expect(container.querySelector('svg[aria-label="cancelled"]')?.getAttribute("class")).toContain(
      "dock-settled-glyph-soft",
    );
    expect(container.querySelector('svg[aria-label="completed"]')?.getAttribute("class")).toContain(
      "dock-settled-glyph",
    );
  });

  it("dismisses Older rows individually", () => {
    const threadId = "thread-1";
    seedRuntimeItems(threadId, [
      makeSettledSubAgentItem("sub:settled-1", "Audit the dock"),
      makeSettledSubAgentItem("sub:settled-2", "Review the diff"),
      makeLiveSubAgentItem("sub:live", "Live task"),
    ]);
    useThreadSubAgentDockStore.getState().reset(threadId);

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Older/ }));
    expect(
      screen.getByRole("button", { name: "Audit the dock · Explore · completed" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Review the diff · Explore · completed" }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Remove Audit the dock from panel" }));
    expect(
      screen.queryByRole("button", { name: "Audit the dock · Explore · completed" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Review the diff · Explore · completed" }),
    ).toBeInTheDocument();

    const dismissed = useThreadSubAgentDockStore.getState().dismissedByThread[threadId];
    expect(dismissed?.["sub:settled-1"]).toBe(true);
    expect(dismissed?.["sub:settled-2"]).toBeUndefined();
    expect(
      screen.getByRole("button", { name: "Review the diff · Explore · completed" }),
    ).toBeInTheDocument();
  });

  it("announces Older run and failure counts and shows the collapsed failure whisper", () => {
    const threadId = "thread-1";
    seedRuntimeItems(threadId, [
      makeSettledSubAgentItem("sub:settled-1", "Audit the dock"),
      {
        id: "sub:settled-2",
        type: "tool_call",
        state: "completed",
        payload: {
          name: "Task",
          status: "error",
          args: { description: "Fix flaky test", subagent_type: "Explore" },
        } satisfies ToolCallPayload,
        streams: {},
      },
      {
        id: "sub:settled-3",
        type: "tool_call",
        state: "completed",
        payload: {
          name: "Task",
          status: "error",
          subAgentStatus: "cancelled",
          args: { description: "Paused migration", subagent_type: "Explore" },
        } satisfies ToolCallPayload,
        streams: {},
      },
      makeLiveSubAgentItem("sub:live", "Live task"),
    ]);
    useThreadSubAgentDockStore.getState().reset(threadId);
    const { container } = render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );

    const older = screen.getByRole("button", { name: "Older, 3 runs, 1 failed" });
    // Icon + count only — the word "failed" stays out of the visible whisper
    // (the accessible name still announces it).
    const whisper = older.querySelector("span[class*='text-danger']");
    expect(whisper).not.toBeNull();
    expect(whisper).toHaveTextContent("1");
    expect(whisper?.textContent).not.toContain("failed");

    fireEvent.click(older);
    expect(older.querySelector("span[class*='text-danger']")).toBeNull();

    // Variant-A glyph mapping on the settled rows: failed keeps full danger,
    // cancelled drops to the soft glyph tone.
    expect(container.querySelector('svg[aria-label="failed"]')).toHaveClass("text-danger");
    expect(container.querySelector('svg[aria-label="cancelled"]')?.getAttribute("class")).toContain(
      "dock-settled-glyph-soft",
    );
    expect(container.querySelector('svg[aria-label="completed"]')?.getAttribute("class")).toContain(
      "dock-settled-glyph",
    );
  });

  it("omits the Older failure whisper when no settled row failed", () => {
    const threadId = "thread-1";
    seedRuntimeItems(threadId, [
      makeSettledSubAgentItem("sub:settled-1", "Audit the dock"),
      makeSettledSubAgentItem("sub:settled-2", "Review the diff"),
      makeLiveSubAgentItem("sub:live", "Live task"),
    ]);
    useThreadSubAgentDockStore.getState().reset(threadId);
    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );

    const older = screen.getByRole("button", { name: "Older, 2 runs" });
    expect(older.querySelector("span[class*='text-danger']")).toBeNull();
  });

  it("keeps settled runs out of the composer strip", () => {
    const threadId = "thread-1";
    seedRuntimeItems(threadId, [
      makeLiveSubAgentItem("sub:live", "Live task"),
      makeSettledSubAgentItem("sub:settled-1", "Audit the dock"),
    ]);
    useThreadSubAgentDockStore.getState().reset(threadId);

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="composer" />
      </AppProvider>,
    );

    expect(screen.getByText("Live task")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Older/ })).not.toBeInTheDocument();
    expect(screen.queryByText("Audit the dock")).not.toBeInTheDocument();
  });

  it("surfaces settled runs that only exist in the loaded history index", () => {
    const threadId = "thread-1";
    seedRuntimeItems(threadId, [makeLiveSubAgentItem("sub:live", "Live task")]);
    seedHistoryIndexEntry(threadId, [
      makeSettledSubAgentItem("sub:indexed-1", "Digested old session"),
      {
        id: "xa:indexed-1",
        type: "tool_call",
        state: "completed",
        payload: {
          name: "Codex · GPT-5.5",
          title: "Reviewed the archive",
          status: "success",
          isCrossagent: true,
          crossagentStatus: "completed",
        } satisfies ToolCallPayload,
        streams: {},
      },
    ]);
    useThreadSubAgentDockStore.getState().reset(threadId);

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );

    // Active section keeps indexed-only rows under Older, while an idle section
    // starts collapsed and surfaces up to 4 inline once expanded.
    const olderButtons = screen.getAllByRole("button", { name: /Older/ });
    expect(olderButtons).toHaveLength(1);
    fireEvent.click(olderButtons[0]!);
    fireEvent.click(screen.getByRole("button", { name: "Crossagents" }));

    expect(
      screen.getByRole("button", { name: "Digested old session · Explore · completed" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Reviewed the archive.*completed/ }),
    ).toBeInTheDocument();
  });

  it("counts index-only failed runs in the Older failure whisper", () => {
    const threadId = "thread-1";
    seedRuntimeItems(threadId, [makeLiveSubAgentItem("sub:live", "Live task")]);
    seedHistoryIndexEntry(threadId, [
      makeSettledSubAgentItem("sub:indexed-ok", "Old completed run"),
      {
        id: "sub:indexed-failed",
        type: "tool_call",
        state: "completed",
        payload: {
          name: "Task",
          status: "error",
          args: { description: "Old failed run", subagent_type: "Explore" },
        } satisfies ToolCallPayload,
        streams: {},
      },
    ]);
    useThreadSubAgentDockStore.getState().reset(threadId);

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );

    // Neither settled row exists in the hydrated window — the merged-view
    // selection still reports the failure for the whisper and aria name.
    expect(screen.getByRole("button", { name: "Older, 2 runs, 1 failed" })).toBeInTheDocument();
  });

  it("falls back to window-only terminal rows when the index boundary is stale", () => {
    const threadId = "thread-1";
    seedRuntimeItems(threadId, [
      makeSettledSubAgentItem("sub:window-1", "Window settled session"),
      makeLiveSubAgentItem("sub:live", "Live task"),
    ]);
    seedHistoryIndexEntry(
      threadId,
      [makeSettledSubAgentItem("sub:indexed-1", "Stale indexed session")],
      { staleGeneration: true },
    );
    useThreadSubAgentDockStore.getState().reset(threadId);

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );

    const olderButtons = screen.getAllByRole("button", { name: /Older/ });
    expect(olderButtons).toHaveLength(1);
    fireEvent.click(olderButtons[0]!);
    expect(
      screen.getByRole("button", { name: "Window settled session · Explore · completed" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Stale indexed session")).not.toBeInTheDocument();
  });

  it("renders status-distinct glyphs and accessible names for settled plain rows", () => {
    const threadId = "thread-1";
    seedRuntimeItems(threadId, [
      makeSettledSubAgentItem("sub:done", "Audit the dock"),
      {
        id: "sub:failed",
        type: "tool_call",
        state: "completed",
        payload: {
          name: "Task",
          status: "error",
          args: { description: "Fix the flaky test", subagent_type: "Explore" },
        } satisfies ToolCallPayload,
        streams: {},
      },
      {
        id: "xa:cancelled",
        type: "tool_call",
        state: "completed",
        payload: {
          name: "Cancel the migration",
          title: "Cancel the migration",
          status: "error",
          isCrossagent: true,
          crossagentStatus: "cancelled",
        } satisfies ToolCallPayload,
        streams: {},
      },
    ]);
    useThreadSubAgentDockStore.getState().reset(threadId);

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Subagents" }));
    fireEvent.click(screen.getByRole("button", { name: "Crossagents" }));

    // <= 4 settled rows per idle section render directly inline without an Older/More button.
    expect(screen.queryByRole("button", { name: /^(Older|More)/ })).not.toBeInTheDocument();

    // Terminal rows carry their status in the accessible name and a distinct
    // leading glyph: soft check for completed, danger alert for failed, soft
    // slash for cancelled.
    const doneRow = screen.getByRole("button", {
      name: "Audit the dock · Explore · completed",
    });
    const failedRow = screen.getByRole("button", {
      name: "Fix the flaky test · Explore · failed",
    });
    const cancelledRow = screen.getByRole("button", {
      name: "Cancel the migration · cancelled",
    });

    const doneIcon = within(doneRow).getByLabelText("completed");
    expect(doneIcon.getAttribute("class")).toContain("dock-settled-glyph");
    expect(doneIcon.querySelector("rect")).toBeNull();

    const failedIcon = within(failedRow).getByLabelText("failed");
    expect(failedIcon).toHaveClass("text-danger");

    const cancelledIcon = within(cancelledRow).getByLabelText("cancelled");
    expect(cancelledIcon.getAttribute("class")).toContain("dock-settled-glyph-soft");
    expect(cancelledIcon.querySelector("line")).not.toBeNull();
  });

  it("pages history until an index-only Older row's parent hydrates, then opens the panel", async () => {
    const threadId = "thread-1";
    seedRuntimeItems(threadId, [makeLiveSubAgentItem("sub:live", "Live task")]);
    const indexed = makeSettledSubAgentItem("sub:indexed-1", "Digested old session");
    seedHistoryIndexEntry(threadId, [indexed]);
    useThreadSubAgentDockStore.getState().reset(threadId);

    // First page returns unrelated rows; the second lands the parent.
    loadOlderThreadRuntimeItemsMock
      .mockImplementationOnce(async () => true)
      .mockImplementationOnce(async () => {
        useAppStore.setState((state) => ({
          runtimeItemIdsByThread: {
            ...state.runtimeItemIdsByThread,
            [threadId]: [indexed.id, ...(state.runtimeItemIdsByThread[threadId] ?? [])],
          },
          runtimeItemsByIdByThread: {
            ...state.runtimeItemsByIdByThread,
            [threadId]: {
              ...state.runtimeItemsByIdByThread[threadId],
              [indexed.id]: indexed,
            },
          },
        }));
        return true;
      });
    // The row was clicked inside the showing Docks tab — the hydration-open
    // guard requires that surface to still be up when paging completes.
    usePanelStore.getState().openThreadDocksPanel("agents");

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Older/ }));
    fireEvent.click(
      screen.getByRole("button", { name: "Digested old session · Explore · completed" }),
    );

    await waitFor(() => {
      expect(loadOlderThreadRuntimeItemsMock).toHaveBeenCalledTimes(2);
      expect(usePanelStore.getState().subAgentPanelContext?.parentItemId).toBe(indexed.id);
    });
    expect(useAppStore.getState().runtimeItemsByIdByThread[threadId]?.[indexed.id]).toBe(indexed);
  });

  it("opens an in-window settled row without paging history", () => {
    const threadId = "thread-1";
    const settled = makeSettledSubAgentItem("sub:settled-1", "Audit the dock");
    seedRuntimeItems(threadId, [settled]);
    useThreadSubAgentDockStore.getState().reset(threadId);

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Subagents" }));
    expect(screen.queryByRole("button", { name: /^(Older|More)/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Audit the dock · Explore · completed" }));

    expect(loadOlderThreadRuntimeItemsMock).not.toHaveBeenCalled();
    expect(usePanelStore.getState().subAgentPanelContext?.parentItemId).toBe(settled.id);
  });

  it("does not open an index-only Older row when history exhausts before the parent lands", async () => {
    const threadId = "thread-1";
    seedRuntimeItems(threadId, [makeLiveSubAgentItem("sub:live", "Live task")]);
    seedHistoryIndexEntry(threadId, [
      makeSettledSubAgentItem("sub:indexed-1", "Digested old session"),
    ]);
    useThreadSubAgentDockStore.getState().reset(threadId);
    // Default mock resolves false: history exhausted, parent never arrives.

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Older/ }));
    fireEvent.click(
      screen.getByRole("button", { name: "Digested old session · Explore · completed" }),
    );

    // The panel gate would reject the open anyway, so the row reports the
    // failure through the shared danger toast instead of opening.
    expect(await screen.findByText("Failed to load earlier messages.")).toBeInTheDocument();
    expect(loadOlderThreadRuntimeItemsMock).toHaveBeenCalled();
    expect(usePanelStore.getState().subAgentPanelContext).toBeNull();
    // Dismiss inside act so the portaled toast leaves the DOM before the
    // next test's assertions (the global queue outlives RTL cleanup).
    act(() => {
      toast.clear();
    });
  });

  it("does not open an Older row when the user navigates away during hydration", async () => {
    const threadId = "thread-1";
    seedRuntimeItems(threadId, [makeLiveSubAgentItem("sub:live", "Live task")]);
    const indexed = makeSettledSubAgentItem("sub:indexed-1", "Digested old session");
    seedHistoryIndexEntry(threadId, [indexed]);
    useThreadSubAgentDockStore.getState().reset(threadId);

    let resolvePage: ((value: boolean) => void) | undefined;
    loadOlderThreadRuntimeItemsMock.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolvePage = resolve;
        }),
    );

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Older/ }));
    fireEvent.click(
      screen.getByRole("button", { name: "Digested old session · Explore · completed" }),
    );
    await waitFor(() => expect(loadOlderThreadRuntimeItemsMock).toHaveBeenCalled());

    // Focus moves to another thread and the page lands with the parent —
    // the stale click must neither open the panel nor surface the toast.
    act(() => {
      useAppStore.setState({
        view: { kind: "thread", panes: ["thread-other"] },
        focusedPaneId: "thread-other",
      });
      useAppStore.setState((state) => ({
        runtimeItemIdsByThread: {
          ...state.runtimeItemIdsByThread,
          [threadId]: [indexed.id, ...(state.runtimeItemIdsByThread[threadId] ?? [])],
        },
        runtimeItemsByIdByThread: {
          ...state.runtimeItemsByIdByThread,
          [threadId]: {
            ...state.runtimeItemsByIdByThread[threadId],
            [indexed.id]: indexed,
          },
        },
      }));
      resolvePage?.(true);
    });
    await act(async () => {});

    expect(usePanelStore.getState().subAgentPanelContext).toBeNull();
    await waitFor(() => {
      expect(screen.queryByText("Failed to load earlier messages.")).toBeNull();
    });
  });

  it("does not open an Older row when the right-panel tab changes during hydration", async () => {
    const threadId = "thread-1";
    seedRuntimeItems(threadId, [makeLiveSubAgentItem("sub:live", "Live task")]);
    const indexed = makeSettledSubAgentItem("sub:indexed-1", "Digested old session");
    seedHistoryIndexEntry(threadId, [indexed]);
    useThreadSubAgentDockStore.getState().reset(threadId);
    usePanelStore.getState().openThreadDocksPanel("agents");

    let resolvePage: ((value: boolean) => void) | undefined;
    loadOlderThreadRuntimeItemsMock.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolvePage = resolve;
        }),
    );

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Older/ }));
    fireEvent.click(
      screen.getByRole("button", { name: "Digested old session · Explore · completed" }),
    );
    await waitFor(() => expect(loadOlderThreadRuntimeItemsMock).toHaveBeenCalled());

    // The user switches to another right-panel tab, then the parent lands —
    // the stale click must not yank them into the subagent.
    act(() => {
      usePanelStore.setState({ rightPanelTab: "files" });
      useAppStore.setState((state) => ({
        runtimeItemIdsByThread: {
          ...state.runtimeItemIdsByThread,
          [threadId]: [indexed.id, ...(state.runtimeItemIdsByThread[threadId] ?? [])],
        },
        runtimeItemsByIdByThread: {
          ...state.runtimeItemsByIdByThread,
          [threadId]: {
            ...state.runtimeItemsByIdByThread[threadId],
            [indexed.id]: indexed,
          },
        },
      }));
      resolvePage?.(true);
    });
    await act(async () => {});

    expect(usePanelStore.getState().subAgentPanelContext).toBeNull();
    expect(usePanelStore.getState().rightPanelTab).toBe("files");
    await waitFor(() => {
      expect(screen.queryByText("Failed to load earlier messages.")).toBeNull();
    });
  });

  it("does not open an Older row when the panel closes during hydration", async () => {
    const threadId = "thread-1";
    seedRuntimeItems(threadId, [makeLiveSubAgentItem("sub:live", "Live task")]);
    const indexed = makeSettledSubAgentItem("sub:indexed-1", "Digested old session");
    seedHistoryIndexEntry(threadId, [indexed]);
    useThreadSubAgentDockStore.getState().reset(threadId);
    usePanelStore.getState().openThreadDocksPanel("agents");

    let resolvePage: ((value: boolean) => void) | undefined;
    loadOlderThreadRuntimeItemsMock.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolvePage = resolve;
        }),
    );

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Older/ }));
    fireEvent.click(
      screen.getByRole("button", { name: "Digested old session · Explore · completed" }),
    );
    await waitFor(() => expect(loadOlderThreadRuntimeItemsMock).toHaveBeenCalled());

    // The user closes the whole panel, then the parent lands — same silent
    // abort: no context, no toast, panel stays closed.
    act(() => {
      usePanelStore.getState().closeAllPanels();
      useAppStore.setState((state) => ({
        runtimeItemIdsByThread: {
          ...state.runtimeItemIdsByThread,
          [threadId]: [indexed.id, ...(state.runtimeItemIdsByThread[threadId] ?? [])],
        },
        runtimeItemsByIdByThread: {
          ...state.runtimeItemsByIdByThread,
          [threadId]: {
            ...state.runtimeItemsByIdByThread[threadId],
            [indexed.id]: indexed,
          },
        },
      }));
      resolvePage?.(true);
    });
    await act(async () => {});

    expect(usePanelStore.getState().subAgentPanelContext).toBeNull();
    expect(usePanelStore.getState().threadDocksPanelOpen).toBe(false);
    await waitFor(() => {
      expect(screen.queryByText("Failed to load earlier messages.")).toBeNull();
    });
  });

  it("renders status glyphs for crew-aligned rows without a provider", () => {
    const threadId = "thread-1";
    const failed: RuntimeChatItem = {
      id: "xa:failed-noprovider",
      type: "tool_call",
      state: "completed",
      payload: {
        name: "Codex · GPT-5.5",
        title: "Failed rollout",
        status: "error",
        isCrossagent: true,
        crossagentStatus: "failed",
        // No crossagentProvider — a pre-upgrade row.
      } satisfies ToolCallPayload,
      streams: {},
    };
    const cancelled: RuntimeChatItem = {
      id: "xa:cancelled-noprovider",
      type: "tool_call",
      state: "completed",
      payload: {
        name: "Codex · GPT-5.5",
        title: "Cancelled deploy",
        status: "error",
        isCrossagent: true,
        crossagentStatus: "cancelled",
      } satisfies ToolCallPayload,
      streams: {},
    };
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [failed.id, cancelled.id] },
      runtimeItemsByIdByThread: { [threadId]: { [failed.id]: failed, [cancelled.id]: cancelled } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
    useAgentStatusesStore.setState({ agentStatuses: [] });

    render(
      <>
        <ActiveSubAgentRow
          threadId={threadId}
          itemId={failed.id}
          placement="right"
          alignWithCrewRows
        />
        <ActiveSubAgentRow
          threadId={threadId}
          itemId={cancelled.id}
          placement="right"
          alignWithCrewRows
        />
      </>,
    );

    // Without a provider the aligned slot falls back to the same
    // status-distinct glyphs the legacy path renders.
    const failedIcon = screen.getByLabelText("failed");
    expect(failedIcon).toHaveClass("text-danger");
    const cancelledIcon = screen.getByLabelText("cancelled");
    expect(cancelledIcon.getAttribute("class")).toContain("dock-settled-glyph-soft");
    expect(screen.getByRole("button", { name: /Failed rollout.*failed/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Cancelled deploy.*cancelled/ })).toBeInTheDocument();
  });

  it("renders a muted paused glyph and label for a paused native run", () => {
    const threadId = "thread-1";
    const paused: RuntimeChatItem = {
      id: "sub:paused",
      type: "tool_call",
      state: "completed",
      payload: {
        name: "Task",
        status: "success",
        subAgentStatus: "paused",
        args: { description: "Paused migration", subagent_type: "Explore" },
      } satisfies ToolCallPayload,
      streams: {},
    };
    seedRuntimeItems(threadId, [paused]);
    useThreadSubAgentDockStore.getState().reset(threadId);

    render(
      <AppProvider>
        <ActiveSubAgentTile threadId={threadId} placement="right" />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Subagents" }));

    // ACP persists a paused run as tool status "success"; subAgentStatus must
    // win over that fallback so the row is not mislabeled completed.
    const row = screen.getByRole("button", { name: "Paused migration · Explore · paused" });
    const icon = within(row).getByLabelText("paused");
    expect(icon.getAttribute("class")).toContain("dock-settled-glyph-soft");
  });

  it("renders child messages through the main timeline parser", async () => {
    const threadId = "thread-1";
    const parentItem = makeSubAgentItem("parent-1");
    const prompt = makeChildItem("prompt-1", parentItem.id, "user_message", {
      content: [{ kind: "text", text: "Inspect the renderer." }],
    });
    const commandOne = makeChildItem("command-1", parentItem.id, "command_execution", {
      command: "pnpm run typecheck",
    });
    const hiddenPlan = makeChildItem("plan-1", parentItem.id, "plan", undefined, {
      plan_text: "internal plan",
    });
    const commandTwo = makeChildItem("command-2", parentItem.id, "command_execution", {
      command: "pnpm run lint",
    });
    const assistant = makeChildItem("assistant-1", parentItem.id, "assistant_message", undefined, {
      assistant_text: "## Child result\n\n- parsed markdown",
    });

    useAppStore.setState({
      runtimeItemIdsByThread: {
        [threadId]: [
          parentItem.id,
          prompt.id,
          commandOne.id,
          hiddenPlan.id,
          commandTwo.id,
          assistant.id,
        ],
      },
      runtimeItemsByIdByThread: {
        [threadId]: {
          [parentItem.id]: parentItem,
          [prompt.id]: prompt,
          [commandOne.id]: commandOne,
          [hiddenPlan.id]: hiddenPlan,
          [commandTwo.id]: commandTwo,
          [assistant.id]: assistant,
        },
      },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
      openSubAgentByThread: { [threadId]: parentItem.id },
    });

    render(
      <AppProvider>
        <SubAgentContent threadId={threadId} parentItemId={parentItem.id} />
      </AppProvider>,
    );

    const dialog = await screen.findByRole("region");
    expect(await within(dialog).findByText("Inspect the renderer.")).toBeInTheDocument();
    expect(within(dialog).getByText(byTextContent("2 commands"))).toBeInTheDocument();
    expect(
      await within(dialog).findByRole("heading", { name: "Child result" }, { timeout: 5_000 }),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole("listitem")).toHaveTextContent("parsed markdown");
    expect(within(dialog).queryByText("internal plan")).not.toBeInTheDocument();
  });

  it.each(["Subagent", "Crossagent"])("loads host-held images in the %s panel", async (panel) => {
    const isCrossagent = panel === "Crossagent";
    const threadId = "image-thread";
    const remoteServerId = "image-host";
    const parent = makeSubAgentItem("image-parent");
    const itemId = "image-view";
    const ref = { threadId, itemId, path: ["images", 0], mime: "image/png", bytes: 80_000 };
    const child = makeChildItem(itemId, parent.id, isCrossagent ? "mcp_tool_call" : "tool_call", {
      name: "View",
      kind: "read",
      status: "success",
      result: "880x700",
      images: [remoteImageRef(ref)],
    });
    const uri = "ui://fixture/panel";
    const app = makeChildItem("mcp-app", parent.id, "mcp_tool_call", {
      name: "show_panel",
      status: "success",
      result: {
        content: [
          {
            type: "resource",
            resource: { uri, mimeType: MCP_APP_MIME_TYPE, text: "<p>Panel</p>" },
          },
        ],
        _meta: {
          [MCP_APP_HOST_META_KEY]: {
            version: 1,
            sessionId: "fd558ade-3aa4-4a2f-a333-b74531737b21",
            toolName: "show_panel",
            resourceUri: uri,
          },
        },
      },
    });
    const listeners = new Set<() => void>();
    let src = "";
    const requestRef = vi.fn<RemoteImageReadiness["requestRef"]>();
    const readiness: RemoteImageReadiness = {
      resolveRef: () => src,
      subscribeRef: (_ref, listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      requestRef,
      resolvePath: () => "",
      subscribePath: () => () => undefined,
      requestPath: () => undefined,
    };
    const { servers, imageReadinessFor } = useRemoteServersStore.getState();
    const { threads } = useAppStore.getState();
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: remoteServerId,
          label: "Image Host",
          endpoint: "http://images.test/",
          accessToken: "test",
          scopes: [],
        },
      ],
      imageReadinessFor: (key) => (key === remoteServerId ? readiness : undefined),
    });
    useAppStore.setState({
      threads: [...threads, { id: threadId, remoteServerId } as Thread],
      runtimeItemIdsByThread: { [threadId]: [parent.id, child.id, app.id] },
      runtimeItemsByIdByThread: {
        [threadId]: {
          [parent.id]: {
            ...parent,
            payload: { ...(parent.payload as ToolCallPayload), isCrossagent },
          },
          [child.id]: child,
          [app.id]: app,
        },
      },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });

    const view = render(
      <AppProvider>
        <SubAgentContent threadId={threadId} parentItemId={parent.id} />
      </AppProvider>,
    );
    try {
      await waitFor(() => expect(requestRef.mock.calls[0]?.[0]).toEqual(ref));
      const card = view.container.querySelector("[data-poracode-image-card]");
      expect(card).toBeInTheDocument();
      expect(card?.querySelector("img")).toBeNull();
      act(() => {
        src = "blob:child-image";
        for (const listener of listeners) listener();
      });
      expect(card?.querySelector("img")).toHaveAttribute("src", src);
      expect(view.container.querySelector("[data-poracode-inline-visual]")).toBeInTheDocument();
      expect(mockMcpAppCard).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      useAppStore.setState({ threads });
      useRemoteServersStore.setState({ servers, imageReadinessFor });
    }
  });

  it("loads child relative and canonical Markdown images through the owning host", async () => {
    await DeferredItemMarkdownInner.preload();
    const threadId = "markdown-thread";
    const remoteServerId = "markdown-host";
    const parent = makeSubAgentItem("markdown-parent");
    const relative = makeChildItem("markdown-relative", parent.id, "assistant_message", undefined, {
      assistant_text: "![Child relative](images/child.png)",
    });
    const canonical = makeChildItem(
      "markdown-canonical",
      parent.id,
      "assistant_message",
      undefined,
      {
        assistant_text: `![Child canonical](<${toLocalFileUrl("C:\\repo\\images\\canonical.png")}>)`,
      },
    );
    const resolvePath = vi.fn<RemoteImageReadiness["resolvePath"]>(() => "blob:child-markdown");
    const readiness: RemoteImageReadiness = {
      resolveRef: () => "",
      subscribeRef: () => () => undefined,
      requestRef: () => undefined,
      resolvePath,
      subscribePath: () => () => undefined,
      requestPath: () => undefined,
    };
    const { servers, imageReadinessFor } = useRemoteServersStore.getState();
    const { threads, projects } = useAppStore.getState();
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: remoteServerId,
          label: "Markdown Host",
          endpoint: "http://markdown.test/",
          accessToken: "test",
          scopes: [],
        },
      ],
      imageReadinessFor: (key) => (key === remoteServerId ? readiness : undefined),
    });
    useAppStore.setState({
      threads: [
        ...threads,
        {
          id: threadId,
          projectId: "markdown-project",
          remoteServerId,
          title: "Markdown child",
          agentKind: "acp-generic",
          config: { model: "fixture" },
          status: "idle",
          attention: "none",
          canResumeWithConfig: false,
          archived: false,
          done: false,
          starred: false,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        } as Thread,
      ],
      projects: [
        ...projects,
        {
          id: "markdown-project",
          name: "Markdown project",
          location: { kind: "windows", path: "C:\\repo" },
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      runtimeItemIdsByThread: { [threadId]: [parent.id, relative.id, canonical.id] },
      runtimeItemsByIdByThread: {
        [threadId]: { [parent.id]: parent, [relative.id]: relative, [canonical.id]: canonical },
      },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });

    const view = render(
      <AppProvider>
        <SubAgentContent threadId={threadId} parentItemId={parent.id} hideHeader />
      </AppProvider>,
    );
    try {
      await waitFor(() => {
        const paths = resolvePath.mock.calls.map(([path]) => localImageCoordinatePath(path));
        expect(paths).toContain("C:/repo/images/child.png");
        expect(paths).toContain("C:/repo/images/canonical.png");
        expect(view.container.querySelectorAll("[data-poracode-image-card]")).toHaveLength(2);
      });
      expect(
        view.container.querySelector("button[aria-label='Open image preview'] img"),
      ).toHaveAttribute("src", "blob:child-markdown");
    } finally {
      view.unmount();
      useAppStore.setState({ threads, projects });
      useRemoteServersStore.setState({ servers, imageReadinessFor });
    }
  });

  it("waits for parent history before declaring a subagent target missing", async () => {
    const threadId = "loading-thread";
    const { threads } = useAppStore.getState();
    useAppStore.setState({
      threads: [
        ...threads,
        {
          id: threadId,
          projectId: "loading-project",
          title: "Loading child",
          agentKind: "acp-generic",
          config: { model: "fixture" },
          status: "idle",
          attention: "none",
          canResumeWithConfig: false,
          archived: false,
          done: false,
          starred: false,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        } as Thread,
      ],
      runtimeHydrationStatus: { [threadId]: "pending" },
    });
    const view = render(
      <AppProvider>
        <SubAgentContent threadId={threadId} parentItemId="missing-parent" hideHeader />
      </AppProvider>,
    );
    try {
      expect(await screen.findByRole("status")).toBeInTheDocument();
      expect(screen.queryByText("Subagent not found.")).not.toBeInTheDocument();

      act(() => {
        useAppStore.setState({
          runtimeHydrationStatus: {},
          runtimeItemIdsByThread: { [threadId]: [] },
          runtimeItemsByIdByThread: { [threadId]: {} },
        });
      });
      expect(await screen.findByText("Subagent not found.")).toBeInTheDocument();
    } finally {
      view.unmount();
      useAppStore.setState({ threads });
    }
  });

  it("defers the first child timeline render until idle", async () => {
    const threadId = "thread-1";
    const parentItem = makeSubAgentItem("parent-1");
    const children = Array.from({ length: 20 }, (_entry, index) =>
      makeChildItem(`assistant-${index}`, parentItem.id, "assistant_message", undefined, {
        assistant_text: `Child message ${index}`,
      }),
    );

    useAppStore.setState({
      runtimeItemIdsByThread: {
        [threadId]: [parentItem.id, ...children.map((item) => item.id)],
      },
      runtimeItemsByIdByThread: {
        [threadId]: {
          [parentItem.id]: parentItem,
          ...Object.fromEntries(children.map((item) => [item.id, item])),
        },
      },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });

    render(<SubAgentContent threadId={threadId} parentItemId={parentItem.id} />);

    expect(screen.queryByText("Child message 19")).not.toBeInTheDocument();
    expect(document.querySelector(".poracode-subagent-skeleton")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    expect(await screen.findByText("Child message 18")).toBeInTheDocument();
    expect(screen.getByText("Child message 19")).toBeInTheDocument();
    expect(screen.getByText("Child message 0")).toBeInTheDocument();
    const scroller = document.querySelector("[data-poracode-chat-scroller]");
    expect(scroller).toHaveClass("opacity-0");
    expect(document.querySelector(".poracode-subagent-skeleton")).toHaveClass("opacity-100");
    await waitFor(() => expect(scroller).toHaveClass("opacity-100"));
    expect(document.querySelector(".poracode-subagent-skeleton")).toHaveClass(
      "invisible",
      "opacity-0",
    );
  });

  it.each(["running", "completed"] as const)(
    "shows cached %s Crossagent content while resubscribing after a remount",
    async (status) => {
      await DeferredItemMarkdownInner.preload();
      const threadId = "thread-1";
      const parentItem: RuntimeChatItem = {
        ...makeSubAgentItem("parent-1"),
        state: status === "running" ? "started" : "completed",
        payload: {
          name: "Cached task",
          status: status === "running" ? "running" : "success",
          isCrossagent: true,
        } satisfies ToolCallPayload,
      };
      const child = makeChildItem("assistant-1", parentItem.id, "assistant_message", undefined, {
        assistant_text: "Cached response",
      });
      useAppStore.setState({
        runtimeItemIdsByThread: { [threadId]: [parentItem.id, child.id] },
        runtimeItemsByIdByThread: {
          [threadId]: { [parentItem.id]: parentItem, [child.id]: child },
        },
        runtimeStructuralVersionByThread: { [threadId]: 1 },
      });
      const content = (
        <SubAgentContent
          threadId={threadId}
          parentItemId={parentItem.id}
          initialScrollRevealDelayMs={0}
        />
      );
      const firstView = render(content);
      expect(await screen.findByText("Cached response")).toBeInTheDocument();
      firstView.unmount();
      expect(mockBridge.subagentUnsubscribe).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId,
          parentItemId: parentItem.id,
        }),
      );

      const history = Promise.withResolvers<{ history: [] }>();
      mockBridge.subagentSubscribe.mockReturnValue(history.promise);
      render(content);

      expect(await screen.findByText("Cached response")).toBeInTheDocument();
      // jsdom has no layout. Give the remounted viewport a stable measurement
      // so reveal follows the normal frame path without the watchdog.
      const scroller = document.querySelector<HTMLElement>("[data-poracode-chat-scroller]");
      expect(scroller).not.toBeNull();
      Object.defineProperties(scroller!, {
        clientHeight: { configurable: true, value: 400 },
        scrollHeight: { configurable: true, value: 400 },
      });
      await waitFor(() => expect(scroller).toHaveClass("opacity-100"));
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(mockBridge.subagentSubscribe).toHaveBeenCalledTimes(2);
      act(() => {
        useAppStore.getState().applyRuntimeEvents(threadId, [
          {
            type: "item.started",
            threadId,
            itemId: "assistant-2",
            itemType: "assistant_message",
            parentItemId: parentItem.id,
          },
          {
            type: "content.delta",
            threadId,
            itemId: "assistant-2",
            stream: "assistant_text",
            delta: "Updated response",
          },
        ]);
      });
      expect(await screen.findByText("Updated response")).toBeInTheDocument();
      await act(async () => history.resolve({ history: [] }));
      expect(screen.getByText("Cached response")).toBeInTheDocument();
      expect(screen.getByText("Updated response")).toBeInTheDocument();
    },
  );

  it("waits for history replay and Markdown before mounting an uncached transcript", async () => {
    const threadId = "thread-1";
    const parentItem = makeSubAgentItem("parent-1");
    const child = makeChildItem("assistant-1", parentItem.id, "assistant_message", undefined, {
      assistant_text: "Prepared message",
    });
    const history = Promise.withResolvers<{ history: [] }>();
    const markdown = Promise.withResolvers<void>();
    mockBridge.subagentSubscribe.mockReturnValue(history.promise);
    const preload = vi
      .spyOn(DeferredItemMarkdownInner, "preload")
      .mockReturnValue(markdown.promise);
    let idle: IdleRequestCallback | undefined;
    vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) => {
      idle = callback;
      return 1;
    });
    vi.stubGlobal("cancelIdleCallback", vi.fn());
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [parentItem.id] },
      runtimeItemsByIdByThread: { [threadId]: { [parentItem.id]: parentItem } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
    const { unmount } = render(
      <SubAgentContent threadId={threadId} parentItemId={parentItem.id} />,
    );
    try {
      await act(async () => idle?.({ didTimeout: false, timeRemaining: () => 50 }));
      expect(screen.queryByText("Prepared message")).not.toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent("Loading");
      await act(async () => {
        useAppStore.setState({
          runtimeItemIdsByThread: { [threadId]: [parentItem.id, child.id] },
          runtimeItemsByIdByThread: {
            [threadId]: { [parentItem.id]: parentItem, [child.id]: child },
          },
          runtimeStructuralVersionByThread: { [threadId]: 2 },
        });
        history.resolve({ history: [] });
      });
      expect(screen.queryByText("Prepared message")).not.toBeInTheDocument();
      await waitFor(() => expect(idle).toBeTypeOf("function"));
      await act(async () => idle?.({ didTimeout: false, timeRemaining: () => 50 }));
      await act(async () => markdown.resolve());
      expect(await screen.findByText("Prepared message")).toBeInTheDocument();
    } finally {
      unmount();
      preload.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("waits for the panel to settle and does not mount late history during exit", async () => {
    const threadId = "thread-1";
    const parentItem = makeSubAgentItem("parent-1");
    const child = makeChildItem("assistant-1", parentItem.id, "assistant_message", undefined, {
      assistant_text: "Deferred transcript",
    });
    const history = Promise.withResolvers<{ history: [] }>();
    mockBridge.subagentSubscribe.mockReturnValue(history.promise);
    const idleCallbacks: IdleRequestCallback[] = [];
    vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) => {
      idleCallbacks.push(callback);
      return idleCallbacks.length;
    });
    vi.stubGlobal("cancelIdleCallback", vi.fn());
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [parentItem.id, child.id] },
      runtimeItemsByIdByThread: { [threadId]: { [parentItem.id]: parentItem, [child.id]: child } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
    const content = <SubAgentContent threadId={threadId} parentItemId={parentItem.id} />;
    const { rerender, unmount } = render(
      <PanelContentDeferredContext value>{content}</PanelContentDeferredContext>,
    );
    try {
      // A pending opening and an interrupted close both defer the first mount.
      await act(async () => history.resolve({ history: [] }));
      expect(idleCallbacks).toHaveLength(0);
      expect(screen.queryByText("Deferred transcript")).not.toBeInTheDocument();
      rerender(<PanelContentDeferredContext value={false}>{content}</PanelContentDeferredContext>);
      await waitFor(() => expect(idleCallbacks).toHaveLength(1));
      await act(async () =>
        idleCallbacks.shift()?.({ didTimeout: false, timeRemaining: () => 50 }),
      );
      expect(await screen.findByText("Deferred transcript")).toBeInTheDocument();
      // Once mounted, keep the current transcript through the exit fade.
      rerender(<PanelContentDeferredContext value>{content}</PanelContentDeferredContext>);
      expect(screen.getByText("Deferred transcript")).toBeInTheDocument();
    } finally {
      unmount();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the pending idle reveal while child entries continue arriving", async () => {
    const threadId = "thread-1";
    const parentItem = makeSubAgentItem("parent-1");
    const children = Array.from({ length: 8 }, (_entry, index) =>
      makeChildItem(`assistant-${index}`, parentItem.id, "assistant_message", undefined, {
        assistant_text: `Child message ${index}`,
      }),
    );
    const idleCallbacks: IdleRequestCallback[] = [];
    const cancelIdleCallback = vi.fn<(id: number) => void>();
    vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) => {
      idleCallbacks.push(callback);
      return idleCallbacks.length;
    });
    vi.stubGlobal("cancelIdleCallback", cancelIdleCallback);

    try {
      useAppStore.setState({
        runtimeItemIdsByThread: { [threadId]: [parentItem.id, children[0]!.id] },
        runtimeItemsByIdByThread: {
          [threadId]: { [parentItem.id]: parentItem, [children[0]!.id]: children[0]! },
        },
        runtimeStructuralVersionByThread: { [threadId]: 1 },
      });

      render(<SubAgentContent threadId={threadId} parentItemId={parentItem.id} />);
      await waitFor(() => expect(idleCallbacks).toHaveLength(1));

      act(() => {
        useAppStore.setState({
          runtimeItemIdsByThread: {
            [threadId]: [parentItem.id, ...children.map((item) => item.id)],
          },
          runtimeItemsByIdByThread: {
            [threadId]: {
              [parentItem.id]: parentItem,
              ...Object.fromEntries(children.map((item) => [item.id, item])),
            },
          },
          runtimeStructuralVersionByThread: { [threadId]: 2 },
        });
      });

      expect(idleCallbacks).toHaveLength(1);
      expect(cancelIdleCallback).not.toHaveBeenCalled();
      await act(async () => {
        idleCallbacks.shift()?.({ didTimeout: false, timeRemaining: () => 50 });
      });
      for (let index = 0; index < children.length; index += 1) {
        expect(screen.getByText(`Child message ${index}`)).toBeInTheDocument();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not restart the timer fallback when child entries arrive", async () => {
    // Warm the deferred Markdown module locally so a reordered first render
    // does not stall on its preload and leave only the Loading skeleton.
    await DeferredItemMarkdownInner.preload();
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", undefined);
    const threadId = "thread-1";
    const parentItem = makeSubAgentItem("parent-1");
    const children = Array.from({ length: 8 }, (_entry, index) =>
      makeChildItem(`assistant-${index}`, parentItem.id, "assistant_message", undefined, {
        assistant_text: `Child message ${index}`,
      }),
    );

    try {
      useAppStore.setState({
        runtimeItemIdsByThread: { [threadId]: [parentItem.id, children[0]!.id] },
        runtimeItemsByIdByThread: {
          [threadId]: { [parentItem.id]: parentItem, [children[0]!.id]: children[0]! },
        },
        runtimeStructuralVersionByThread: { [threadId]: 1 },
      });
      render(<SubAgentContent threadId={threadId} parentItemId={parentItem.id} />);

      await act(async () => Promise.resolve());
      await act(async () => vi.advanceTimersByTime(10));
      act(() => {
        useAppStore.setState({
          runtimeItemIdsByThread: {
            [threadId]: [parentItem.id, ...children.map((item) => item.id)],
          },
          runtimeItemsByIdByThread: {
            [threadId]: {
              [parentItem.id]: parentItem,
              ...Object.fromEntries(children.map((item) => [item.id, item])),
            },
          },
          runtimeStructuralVersionByThread: { [threadId]: 2 },
        });
      });
      await act(async () => vi.advanceTimersByTime(6));

      for (let index = 0; index < children.length; index += 1) {
        expect(screen.getByText(`Child message ${index}`)).toBeInTheDocument();
      }
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("mounts the complete tool-group count in one idle pass", async () => {
    const threadId = "thread-1";
    const runningParent = makeSubAgentItem("parent-1");
    const parentItem: RuntimeChatItem = {
      ...runningParent,
      state: "completed",
      payload: { ...(runningParent.payload as ToolCallPayload), status: "success" },
    };
    const commands = Array.from({ length: 250 }, (_entry, index) =>
      makeChildItem(`command-${index}`, parentItem.id, "command_execution", {
        command: `echo ${index}`,
      }),
    );
    const idleCallbacks: IdleRequestCallback[] = [];
    vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) => {
      idleCallbacks.push(callback);
      return idleCallbacks.length;
    });
    vi.stubGlobal("cancelIdleCallback", vi.fn());

    try {
      useAppStore.setState({
        runtimeItemIdsByThread: {
          [threadId]: [parentItem.id, ...commands.map((item) => item.id)],
        },
        runtimeItemsByIdByThread: {
          [threadId]: {
            [parentItem.id]: parentItem,
            ...Object.fromEntries(commands.map((item) => [item.id, item])),
          },
        },
        runtimeStructuralVersionByThread: { [threadId]: 1 },
      });

      render(<SubAgentContent threadId={threadId} parentItemId={parentItem.id} />);

      expect(document.querySelector(".poracode-subagent-skeleton")).toHaveClass("opacity-100");
      await waitFor(() => expect(idleCallbacks).toHaveLength(1));
      await act(async () => {
        idleCallbacks.shift()?.({ didTimeout: false, timeRemaining: () => 50 });
      });
      expect(await screen.findByText(byTextContent("250 commands"))).toBeInTheDocument();
      expect(idleCallbacks).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("applies complete tool-group appends and truncations without restarting the reveal", async () => {
    // Warm the deferred Markdown module locally so a reordered first render
    // does not stall on its preload and leave only the Loading skeleton.
    await DeferredItemMarkdownInner.preload();
    const threadId = "thread-1";
    const parentItem = makeSubAgentItem("parent-1");
    const commands = Array.from({ length: 201 }, (_entry, index) =>
      makeChildItem(`command-${index}`, parentItem.id, "command_execution", {
        command: `echo ${index}`,
      }),
    );
    const idleCallbacks: IdleRequestCallback[] = [];
    vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) => {
      idleCallbacks.push(callback);
      return idleCallbacks.length;
    });
    vi.stubGlobal("cancelIdleCallback", vi.fn());

    try {
      useAppStore.setState({
        runtimeItemIdsByThread: {
          [threadId]: [parentItem.id, commands[0]!.id, commands[1]!.id],
        },
        runtimeItemsByIdByThread: {
          [threadId]: {
            [parentItem.id]: parentItem,
            [commands[0]!.id]: commands[0]!,
            [commands[1]!.id]: commands[1]!,
          },
        },
        runtimeStructuralVersionByThread: { [threadId]: 1 },
      });
      render(<SubAgentContent threadId={threadId} parentItemId={parentItem.id} />);

      await waitFor(() => expect(idleCallbacks.length).toBeGreaterThan(0));
      await act(async () => {
        idleCallbacks.shift()?.({ didTimeout: false, timeRemaining: () => 50 });
      });
      expect(screen.getByText(byTextContent("2 commands"))).toBeInTheDocument();

      act(() => {
        useAppStore.setState({
          runtimeItemIdsByThread: {
            [threadId]: [parentItem.id, ...commands.map((item) => item.id)],
          },
          runtimeItemsByIdByThread: {
            [threadId]: {
              [parentItem.id]: parentItem,
              ...Object.fromEntries(commands.map((item) => [item.id, item])),
            },
          },
          runtimeStructuralVersionByThread: { [threadId]: 2 },
        });
      });
      expect(screen.getByText(byTextContent("201 commands"))).toBeInTheDocument();
      expect(idleCallbacks).toHaveLength(0);

      act(() => {
        useAppStore.setState({
          runtimeItemIdsByThread: {
            [threadId]: [parentItem.id, commands[0]!.id, commands[1]!.id],
          },
          runtimeItemsByIdByThread: {
            [threadId]: {
              [parentItem.id]: parentItem,
              [commands[0]!.id]: commands[0]!,
              [commands[1]!.id]: commands[1]!,
            },
          },
          runtimeStructuralVersionByThread: { [threadId]: 3 },
        });
      });
      expect(screen.getByText(byTextContent("2 commands"))).toBeInTheDocument();

      act(() => {
        useAppStore.setState({
          runtimeItemIdsByThread: {
            [threadId]: [parentItem.id, ...commands.map((item) => item.id)],
          },
          runtimeItemsByIdByThread: {
            [threadId]: {
              [parentItem.id]: parentItem,
              ...Object.fromEntries(commands.map((item) => [item.id, item])),
            },
          },
          runtimeStructuralVersionByThread: { [threadId]: 4 },
        });
      });
      expect(screen.getByText(byTextContent("201 commands"))).toBeInTheDocument();
      expect(idleCallbacks).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not present the final child tool group as live after the subagent completes", async () => {
    const threadId = "thread-1";
    const runningParent = makeSubAgentItem("parent-1");
    const parentItem: RuntimeChatItem = {
      ...runningParent,
      state: "completed",
      payload: { ...(runningParent.payload as ToolCallPayload), status: "success" },
    };
    const commandOne = makeChildItem("command-1", parentItem.id, "command_execution", {
      command: "pnpm run typecheck",
    });
    const commandTwo = makeChildItem("command-2", parentItem.id, "command_execution", {
      command: "pnpm run lint",
    });

    useAppStore.setState({
      runtimeItemIdsByThread: {
        [threadId]: [parentItem.id, commandOne.id, commandTwo.id],
      },
      runtimeItemsByIdByThread: {
        [threadId]: {
          [parentItem.id]: parentItem,
          [commandOne.id]: commandOne,
          [commandTwo.id]: commandTwo,
        },
      },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
      openSubAgentByThread: { [threadId]: parentItem.id },
    });

    render(
      <AppProvider>
        <SubAgentContent threadId={threadId} parentItemId={parentItem.id} />
      </AppProvider>,
    );

    const dialog = await screen.findByRole("region");
    expect(
      (await within(dialog).findByText(byTextContent("2 commands"))).closest("button"),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("shows an explicit terminal status for a cancelled Crossagent", async () => {
    const threadId = "thread-1";
    const runningParent = makeSubAgentItem("parent-1");
    const parentItem: RuntimeChatItem = {
      ...runningParent,
      state: "completed",
      payload: {
        ...(runningParent.payload as ToolCallPayload),
        status: "error",
        isCrossagent: true,
        crossagentStatus: "cancelled",
      },
    };

    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [parentItem.id] },
      runtimeItemsByIdByThread: { [threadId]: { [parentItem.id]: parentItem } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });

    render(<SubAgentContent threadId={threadId} parentItemId={parentItem.id} />);

    expect(await screen.findByText("Cancelled")).toBeInTheDocument();
  });

  it("derives the terminal status for persisted Crossagents without the new status field", async () => {
    const threadId = "thread-1";
    const runningParent = makeSubAgentItem("parent-1");
    const parentItem: RuntimeChatItem = {
      ...runningParent,
      state: "completed",
      payload: {
        ...(runningParent.payload as ToolCallPayload),
        status: "success",
        isCrossagent: true,
      },
    };

    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [parentItem.id] },
      runtimeItemsByIdByThread: { [threadId]: { [parentItem.id]: parentItem } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });

    render(<SubAgentContent threadId={threadId} parentItemId={parentItem.id} />);

    expect(await screen.findByText("Completed")).toBeInTheDocument();
  });

  it("hands an open target to its host and consumes the transient store signal", async () => {
    const threadId = "thread-1";
    const parentItem = makeSubAgentItem("parent-1");
    const onOpen = vi.fn<(parentItemId: string, projectLocation?: ProjectLocation) => void>();
    useAppStore.setState({
      openSubAgentByThread: { [threadId]: parentItem.id },
    });

    render(
      <SubAgentOpenController
        threadId={threadId}
        projectLocation={{ kind: "posix", path: "/repo" }}
        onOpen={onOpen}
      />,
    );

    await waitFor(() => {
      expect(onOpen).toHaveBeenCalledWith(parentItem.id, { kind: "posix", path: "/repo" });
    });
    expect(useAppStore.getState().openSubAgentByThread[threadId]).toBeNull();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("still applies legacy-host subscribe history after the overlay unmounts", async () => {
    const threadId = "thread-1";
    const parentItem = makeSubAgentItem("parent-1");
    let resolveSubscribe: ((value: SubAgentSubscribeResult) => void) | undefined;
    mockBridge.subagentSubscribe.mockReset().mockImplementation(
      () =>
        new Promise<SubAgentSubscribeResult>((resolve) => {
          resolveSubscribe = resolve;
        }),
    );

    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [parentItem.id] },
      runtimeItemsByIdByThread: { [threadId]: { [parentItem.id]: parentItem } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });

    const view = render(
      <SubAgentContent threadId={threadId} parentItemId={parentItem.id} hideHeader />,
    );

    await waitFor(() => expect(mockBridge.subagentSubscribe).toHaveBeenCalled());
    view.unmount();

    resolveSubscribe?.({
      history: [
        {
          type: "item.started",
          threadId,
          itemId: "child-late",
          itemType: "assistant_message",
          parentItemId: parentItem.id,
        },
        {
          type: "content.delta",
          threadId,
          itemId: "child-late",
          stream: "assistant_text",
          delta: "preserved after unmount",
        },
      ],
    });

    await waitFor(() => {
      const child = useAppStore.getState().runtimeItemsByIdByThread[threadId]?.["child-late"];
      expect(child).toBeDefined();
      expect(child?.streams.assistant_text).toBe("preserved after unmount");
      expect(child?.parentItemId).toBe(parentItem.id);
    });
  });

  it("skips a late legacy release when a newer watcher owns the same target", async () => {
    const threadId = "legacy-remount";
    const parent = makeSubAgentItem("parent-1");
    let resolveFirst: ((value: SubAgentSubscribeResult) => void) | undefined;
    let subscribeCount = 0;
    mockBridge.subagentSubscribe.mockReset().mockImplementation(() => {
      subscribeCount += 1;
      if (subscribeCount === 1) {
        return new Promise<SubAgentSubscribeResult>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve({ history: [] });
    });
    mockBridge.subagentUnsubscribe.mockReset().mockResolvedValue(undefined);
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [parent.id] },
      runtimeItemsByIdByThread: { [threadId]: { [parent.id]: parent } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });

    const first = render(
      <SubAgentContent threadId={threadId} parentItemId={parent.id} hideHeader />,
    );
    await waitFor(() => expect(mockBridge.subagentSubscribe).toHaveBeenCalledTimes(1));
    const firstViewer = mockBridge.subagentSubscribe.mock.calls[0]![0].viewerId;
    first.unmount();

    const second = render(
      <SubAgentContent threadId={threadId} parentItemId={parent.id} hideHeader />,
    );
    await waitFor(() => expect(mockBridge.subagentSubscribe).toHaveBeenCalledTimes(2));
    const secondViewer = mockBridge.subagentSubscribe.mock.calls[1]![0].viewerId;
    expect(secondViewer).not.toBe(firstViewer);

    resolveFirst?.({ history: [] });
    await act(async () => Promise.resolve());
    expect(mockBridge.subagentUnsubscribe).not.toHaveBeenCalled();

    second.unmount();
    await waitFor(() =>
      expect(mockBridge.subagentUnsubscribe).toHaveBeenCalledWith(
        expect.objectContaining({ viewerId: secondViewer, threadId, parentItemId: parent.id }),
      ),
    );
    expect(mockBridge.subagentUnsubscribe).not.toHaveBeenCalledWith(
      expect.objectContaining({ viewerId: firstViewer }),
    );
  });

  it("releases a late scoped lease after the same target remounts", async () => {
    const threadId = "scoped-remount";
    const parent = makeSubAgentItem("parent-1");
    let resolveFirst: ((value: SubAgentSubscribeResult) => void) | undefined;
    let subscribeCount = 0;
    mockBridge.subagentSubscribe.mockReset().mockImplementation(() => {
      subscribeCount += 1;
      if (subscribeCount === 1) {
        return new Promise<SubAgentSubscribeResult>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve({ history: [], leaseMs: 90_000 });
    });
    mockBridge.subagentUnsubscribe.mockReset().mockResolvedValue(undefined);
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [parent.id] },
      runtimeItemsByIdByThread: { [threadId]: { [parent.id]: parent } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });

    const first = render(
      <SubAgentContent threadId={threadId} parentItemId={parent.id} hideHeader />,
    );
    await waitFor(() => expect(mockBridge.subagentSubscribe).toHaveBeenCalledTimes(1));
    const firstViewer = mockBridge.subagentSubscribe.mock.calls[0]![0].viewerId;
    first.unmount();

    const second = render(
      <SubAgentContent threadId={threadId} parentItemId={parent.id} hideHeader />,
    );
    await waitFor(() => expect(mockBridge.subagentSubscribe).toHaveBeenCalledTimes(2));

    resolveFirst?.({ history: [], leaseMs: 90_000 });
    await waitFor(() =>
      expect(mockBridge.subagentUnsubscribe).toHaveBeenCalledWith(
        expect.objectContaining({ viewerId: firstViewer, threadId, parentItemId: parent.id }),
      ),
    );
    expect(second).toBeDefined();
    second.unmount();
  });

  it("releases the last legacy viewer on close", async () => {
    const threadId = "legacy-last-close";
    const parent = makeSubAgentItem("parent-1");
    let resolveSubscribe: ((value: SubAgentSubscribeResult) => void) | undefined;
    mockBridge.subagentSubscribe.mockReset().mockImplementation(
      () =>
        new Promise<SubAgentSubscribeResult>((resolve) => {
          resolveSubscribe = resolve;
        }),
    );
    mockBridge.subagentUnsubscribe.mockReset().mockResolvedValue(undefined);
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [parent.id] },
      runtimeItemsByIdByThread: { [threadId]: { [parent.id]: parent } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });

    const view = render(
      <SubAgentContent threadId={threadId} parentItemId={parent.id} hideHeader />,
    );
    await waitFor(() => expect(mockBridge.subagentSubscribe).toHaveBeenCalledTimes(1));
    const viewerId = mockBridge.subagentSubscribe.mock.calls[0]![0].viewerId;
    view.unmount();
    resolveSubscribe?.({ history: [] });
    await waitFor(() =>
      expect(mockBridge.subagentUnsubscribe).toHaveBeenCalledWith(
        expect.objectContaining({ viewerId, threadId, parentItemId: parent.id }),
      ),
    );
  });

  it("grants a viewer lease only for active parents and releases completed ones", async () => {
    vi.useFakeTimers();
    const threadId = "completed-lease";
    const runningParent = makeSubAgentItem("parent-1");
    const completedParent: RuntimeChatItem = {
      ...runningParent,
      state: "completed",
      payload: { ...(runningParent.payload as ToolCallPayload), status: "success" },
    };
    mockBridge.subagentSubscribe.mockReset().mockResolvedValue({
      history: [],
      leaseMs: 90_000,
    });
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [completedParent.id] },
      runtimeItemsByIdByThread: { [threadId]: { [completedParent.id]: completedParent } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
    const view = render(
      <SubAgentContent threadId={threadId} parentItemId={completedParent.id} hideHeader />,
    );
    try {
      await act(async () => Promise.resolve());
      expect(mockBridge.subagentSubscribe).toHaveBeenCalledTimes(1);
      expect(mockBridge.subagentUnsubscribe).toHaveBeenCalledTimes(1);
      await act(async () => {
        vi.advanceTimersByTime(180_000);
      });
      await act(async () => Promise.resolve());
      expect(mockBridge.subagentSubscribe).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it("renews the same viewer while active and stops on parent completion", async () => {
    vi.useFakeTimers();
    const threadId = "active-lease";
    const parent = makeSubAgentItem("parent-1");
    mockBridge.subagentSubscribe.mockReset().mockResolvedValue({
      history: [],
      leaseMs: 90_000,
    });
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [parent.id] },
      runtimeItemsByIdByThread: { [threadId]: { [parent.id]: parent } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
    const view = render(
      <SubAgentContent threadId={threadId} parentItemId={parent.id} hideHeader />,
    );
    try {
      await act(async () => Promise.resolve());
      expect(mockBridge.subagentSubscribe).toHaveBeenCalledTimes(1);
      const viewerId = mockBridge.subagentSubscribe.mock.calls[0]![0].viewerId;
      expect(viewerId).toEqual(expect.any(String));

      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });
      await act(async () => Promise.resolve());
      expect(mockBridge.subagentSubscribe).toHaveBeenCalledTimes(2);
      expect(mockBridge.subagentSubscribe.mock.calls[1]![0].viewerId).toBe(viewerId);

      const completedParent: RuntimeChatItem = {
        ...parent,
        state: "completed",
        payload: { ...(parent.payload as ToolCallPayload), status: "success" },
      };
      act(() => {
        useAppStore.setState({
          runtimeItemsByIdByThread: {
            [threadId]: { [completedParent.id]: completedParent },
          },
        });
      });
      await act(async () => Promise.resolve());
      expect(mockBridge.subagentUnsubscribe).toHaveBeenCalledWith(
        expect.objectContaining({ viewerId, threadId, parentItemId: parent.id }),
      );

      await act(async () => {
        vi.advanceTimersByTime(180_000);
      });
      await act(async () => Promise.resolve());
      expect(mockBridge.subagentSubscribe).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it("retries a rejected initial subscribe with the same viewer before renewing", async () => {
    vi.useFakeTimers();
    const threadId = "retry-lease";
    const parent = makeSubAgentItem("parent-1");
    mockBridge.subagentSubscribe
      .mockReset()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValue({ history: [], leaseMs: 90_000 });
    mockBridge.subagentUnsubscribe.mockReset().mockResolvedValue(undefined);
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [parent.id] },
      runtimeItemsByIdByThread: { [threadId]: { [parent.id]: parent } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
    const view = render(
      <SubAgentContent threadId={threadId} parentItemId={parent.id} hideHeader />,
    );
    try {
      await act(async () => Promise.resolve());
      expect(mockBridge.subagentSubscribe).toHaveBeenCalledTimes(1);
      const viewerId = mockBridge.subagentSubscribe.mock.calls[0]![0].viewerId;
      expect(viewerId).toEqual(expect.any(String));
      expect(mockBridge.subagentUnsubscribe).not.toHaveBeenCalled();

      await act(async () => {
        vi.advanceTimersByTime(999);
      });
      await act(async () => Promise.resolve());
      expect(mockBridge.subagentSubscribe).toHaveBeenCalledTimes(1);

      await act(async () => {
        vi.advanceTimersByTime(1);
      });
      await act(async () => Promise.resolve());
      expect(mockBridge.subagentSubscribe).toHaveBeenCalledTimes(2);
      expect(mockBridge.subagentSubscribe.mock.calls[1]![0].viewerId).toBe(viewerId);
      expect(mockBridge.subagentUnsubscribe).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it("releases a granted viewer when the panel closes before subscribe resolves", async () => {
    const threadId = "close-before-subscribe";
    const parent = makeSubAgentItem("parent-1");
    let resolveSubscribe: ((value: SubAgentSubscribeResult) => void) | undefined;
    mockBridge.subagentSubscribe.mockReset().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSubscribe = resolve;
        }),
    );
    useAppStore.setState({
      runtimeItemIdsByThread: { [threadId]: [parent.id] },
      runtimeItemsByIdByThread: { [threadId]: { [parent.id]: parent } },
      runtimeStructuralVersionByThread: { [threadId]: 1 },
    });
    const view = render(
      <SubAgentContent threadId={threadId} parentItemId={parent.id} hideHeader />,
    );
    await waitFor(() => expect(mockBridge.subagentSubscribe).toHaveBeenCalledTimes(1));
    const viewerId = mockBridge.subagentSubscribe.mock.calls[0]![0].viewerId;
    view.unmount();
    resolveSubscribe?.({ history: [], leaseMs: 90_000 });
    await waitFor(() =>
      expect(mockBridge.subagentUnsubscribe).toHaveBeenCalledWith(
        expect.objectContaining({ viewerId, threadId, parentItemId: parent.id }),
      ),
    );
    expect(mockBridge.subagentSubscribe).toHaveBeenCalledTimes(1);
  });
});

function makeSubAgentItem(id: string): RuntimeChatItem {
  const payload: ToolCallPayload = {
    name: "Task",
    status: "running",
    args: {
      description: "Critiquing opencode fix",
      subagent_type: "rubber-duck",
    },
  };

  return {
    id,
    type: "tool_call",
    state: "started",
    payload,
    streams: {},
  };
}

function makeChildItem(
  id: string,
  parentItemId: string,
  type: RuntimeChatItem["type"],
  payload?: unknown,
  streams: RuntimeChatItem["streams"] = {},
): RuntimeChatItem {
  return {
    id,
    parentItemId,
    type,
    state: "completed",
    ...(payload !== undefined ? { payload } : {}),
    streams,
  };
}
