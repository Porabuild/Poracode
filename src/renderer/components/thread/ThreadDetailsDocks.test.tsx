import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentStatus, Thread, UsageSnapshot } from "@/shared/contracts";
import { AppProvider } from "@/renderer/components/ui/provider";
import { useAppStore } from "@/renderer/state/appStore";
import { useGitStore } from "@/renderer/state/gitStore";
import { useProviderUsageStore } from "@/renderer/state/providerUsageStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { ContextUsageRing } from "./ThreadContextIndicator";
import { ThreadContextWindowDock } from "./ThreadContextWindowDock";
import {
  ThreadAgentUsageDock as AgentUsageDock,
  ThreadWorkspaceDock,
  useThreadAgentUsage,
} from "./ThreadDetailsDocks";
import { useHostUsageStore } from "@/renderer/state/hostUsageStore";

function ThreadAgentUsageDock({ threadId }: { threadId: string }) {
  return <AgentUsageDock usage={useThreadAgentUsage(threadId)} />;
}

const thread: Thread = {
  id: "t1",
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
  worktreePath: "C:/repo/worktree",
  worktreeBranch: "feature",
  sessionRef: { providerSessionId: "session-one", discoveredAt: "2026-10-19" },
  createdAt: "2026-10-19",
  updatedAt: "2026-10-19",
};

function snapshot(providerId: string, amount: number): UsageSnapshot {
  return {
    providerId,
    status: "ok",
    fetchedAt: Date.now(),
    windows: [],
    cost: { amount, currency: "USD", period: "cycle", estimated: false },
  };
}

afterEach(() => vi.restoreAllMocks());

beforeEach(() => {
  useAppStore.setState({
    threads: [thread, { ...thread, id: "t2", agentKind: "claude" }],
    projects: [
      {
        id: "p1",
        name: "Repository",
        location: { kind: "windows", path: "C:/repo" },
        createdAt: "2026-10-19",
      },
    ],
    runtimeContextByThread: {},
  });
  useProviderUsageStore.setState({ snapshots: {} });
  useRemoteServersStore.setState({ servers: [], runtime: {} });
  useSharedSettings.setState({
    agentInstances: {},
    usage: { ...useSharedSettings.getState().usage, showEstimatedCost: false },
  });
  useHostUsageStore.setState({ hosts: {} });
});

describe("Thread details", () => {
  it("expands the context window inline from its compact summary and collapses it independently", () => {
    useAppStore.setState({
      runtimeContextByThread: {
        t1: {
          usedTokens: 20000,
          maxTokens: 100000,
          breakdown: [
            { id: "messages", label: "Messages", tokens: 15000 },
            { id: "tools", label: "Tools", tokens: 5000 },
          ],
        },
      },
    });
    render(
      <AppProvider>
        <ThreadContextWindowDock threadId="t1" />
      </AppProvider>,
    );
    const context = within(screen.getByRole("region", { name: "Context window" }));
    const header = context.getByRole("button", { name: "Context window" });
    expect(header).toHaveTextContent("20K / 100K tokens");
    expect(context.queryByText("Messages")).not.toBeInTheDocument();
    fireEvent.click(header);
    expect(context.getByText("20K used")).toBeInTheDocument();
    expect(context.getByText("100K limit")).toBeInTheDocument();
    expect(context.getByText("15,000")).toBeInTheDocument();
    expect(context.getByText("Tools")).toBeInTheDocument();
    expect(context.getByText("5,000")).toBeInTheDocument();
    fireEvent.click(context.getByRole("button", { name: "Collapse context window" }));
    expect(context.queryByText("Messages")).not.toBeInTheDocument();
    expect(header).toHaveAttribute("aria-expanded", "false");
  });

  it("allows inspecting a breakdown without reported totals", () => {
    useAppStore.setState({
      runtimeContextByThread: {
        t1: { breakdown: [{ id: "tools", label: "Tools", tokens: 0 }] },
      },
    });
    render(
      <AppProvider>
        <ThreadContextWindowDock threadId="t1" />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Context window" }));
    const details = within(screen.getByRole("region", { name: "Context window" }));
    expect(details.getByText("Tools")).toBeInTheDocument();
    expect(details.getByText("0")).toBeInTheDocument();
    expect(details.getByText("Unknown limit")).toBeInTheDocument();
  });

  it("keeps thread info and the context window independent when both are mounted", () => {
    useAppStore.setState({
      runtimeContextByThread: {
        t1: {
          usedTokens: 20000,
          maxTokens: 100000,
          breakdown: [{ id: "messages", label: "Messages", tokens: 15000 }],
        },
      },
    });
    render(
      <AppProvider>
        <ThreadWorkspaceDock threadId="t1" />
        <ThreadContextWindowDock threadId="t1" />
      </AppProvider>,
    );
    const info = within(screen.getByRole("region", { name: "Thread info" }));
    const context = within(screen.getByRole("region", { name: "Context window" }));
    const infoHeader = info.getByRole("button", { name: "Thread info" });
    const contextHeader = context.getByRole("button", { name: "Context window" });
    expect(infoHeader).toHaveAttribute("aria-expanded", "false");
    expect(contextHeader).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(infoHeader);
    expect(infoHeader).toHaveAttribute("aria-expanded", "true");
    expect(contextHeader).toHaveAttribute("aria-expanded", "false");
    expect(info.getByText("session-one")).toBeInTheDocument();
    // Token breakdown lives only in the context window; workspace metadata
    // only in thread info.
    expect(info.queryByText("Messages")).not.toBeInTheDocument();
    expect(info.queryByText(/tokens/)).not.toBeInTheDocument();
    expect(context.queryByText("session-one")).not.toBeInTheDocument();
    expect(context.queryByText("C:/repo/worktree")).not.toBeInTheDocument();

    fireEvent.click(contextHeader);
    expect(contextHeader).toHaveAttribute("aria-expanded", "true");
    expect(infoHeader).toHaveAttribute("aria-expanded", "true");
    expect(context.getByText("Messages")).toBeInTheDocument();

    fireEvent.click(info.getByRole("button", { name: "Collapse thread info" }));
    expect(infoHeader).toHaveAttribute("aria-expanded", "false");
    expect(contextHeader).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(context.getByRole("button", { name: "Collapse context window" }));
    expect(contextHeader).toHaveAttribute("aria-expanded", "false");
  });

  it("renders the context window's explanatory empty state without reported usage", () => {
    render(
      <AppProvider>
        <ThreadContextWindowDock threadId="t1" />
      </AppProvider>,
    );
    const header = screen.getByRole("button", { name: "Context window" });
    expect(header).toHaveTextContent("Provider has not reported token usage.");
    fireEvent.click(header);
    const context = within(screen.getByRole("region", { name: "Context window" }));
    expect(context.getByText("Unknown used")).toBeInTheDocument();
    expect(context.getByText("Unknown limit")).toBeInTheDocument();
    expect(context.getByText("Provider has not reported token usage.")).toBeInTheDocument();
  });

  it("renders nothing for a missing thread", () => {
    render(
      <AppProvider>
        <ThreadWorkspaceDock threadId="missing" />
        <ThreadContextWindowDock threadId="missing" />
      </AppProvider>,
    );
    expect(screen.queryByRole("region", { name: "Thread info" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Context window" })).not.toBeInTheDocument();
  });

  it("updates the context window on runtime reports without touching thread info", () => {
    render(
      <AppProvider>
        <ThreadWorkspaceDock threadId="t1" />
        <ThreadContextWindowDock threadId="t1" />
      </AppProvider>,
    );
    const infoHeader = screen.getByRole("button", { name: "Thread info" });
    expect(infoHeader).toHaveTextContent("feature");

    act(() => {
      useAppStore.setState({
        runtimeContextByThread: { t1: { usedTokens: 123 } },
      });
    });
    expect(screen.getByRole("button", { name: "Context window" })).toHaveTextContent("123 tokens");
    expect(infoHeader).toHaveTextContent("feature");
    expect(infoHeader).not.toHaveTextContent(/tokens/);
  });

  it("resolves the configured model context limit from the paired host's agentStatus", () => {
    const codexStatus: AgentStatus = {
      kind: "codex",
      label: "Codex",
      installed: true,
      authState: "authenticated",
      envKind: "windows",
      capabilities: {
        models: [{ id: "test", label: "Test" }],
        efforts: [],
        modelEfforts: {},
        contextSizes: [{ id: "250k", label: "250K" }],
        modelContextSizes: { test: ["250k"] },
        modes: [],
        approvalPolicies: [],
        sandboxModes: [],
        supportsResume: true,
        supportsDirectInput: true,
        liveInputMode: "terminal",
        presentationMode: "gui",
        settingDefs: [],
      },
    };
    useAppStore.setState({
      threads: [{ ...thread, remoteServerId: "remote", projectId: "remote:p1" }],
      projects: [
        {
          id: "remote:p1",
          remoteServerId: "remote",
          name: "Repository",
          location: { kind: "posix", path: "/repo" },
          createdAt: "2026-10-19",
        },
      ],
      runtimeContextByThread: { t1: { usedTokens: 25_000 } },
    });
    useRemoteServersStore.setState({
      runtime: {
        remote: {
          status: "online",
          projects: [],
          threads: [],
          agentStatuses: {
            windows: [codexStatus],
            wsl: [],
            updatedAt: "2026-10-19T00:00:00.000Z",
          },
        },
      },
    });

    render(
      <AppProvider>
        <ThreadContextWindowDock threadId="t1" />
      </AppProvider>,
    );
    const context = within(screen.getByRole("region", { name: "Context window" }));
    expect(context.getByRole("button", { name: "Context window" })).toHaveTextContent(
      "25K / 250K tokens",
    );
  });

  it("respects the estimated cost preference while preserving reported tokens", () => {
    useProviderUsageStore.getState().setSnapshots([
      {
        ...snapshot("codex", 12.34),
        tokens: { total: 1000 },
        cost: { amount: 12.34, currency: "USD", period: "cycle", estimated: true },
      },
    ]);
    render(
      <AppProvider>
        <ThreadAgentUsageDock threadId="t1" />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Expand agent usage" }));
    expect(screen.queryByText(/12\.34/)).not.toBeInTheDocument();
    expect(screen.getByText(/1\.0K tokens/)).toBeInTheDocument();
    act(() => {
      useSharedSettings.setState({
        usage: { ...useSharedSettings.getState().usage, showEstimatedCost: true },
      });
    });
    expect(screen.getByText(/12\.34/)).toBeInTheDocument();
    expect(screen.getByText(/1\.0K tokens/)).toBeInTheDocument();
  });

  it("omits the usage section when its only reported value is a hidden estimate", () => {
    useProviderUsageStore.getState().setSnapshots([
      {
        ...snapshot("codex", 12.34),
        cost: { amount: 12.34, currency: "USD", period: "cycle", estimated: true },
      },
    ]);
    render(
      <AppProvider>
        <ThreadAgentUsageDock threadId="t1" />
      </AppProvider>,
    );
    expect(screen.queryByLabelText("Agent usage")).not.toBeInTheDocument();
  });

  it("retains reported zero token consumption when cost is also present", () => {
    useProviderUsageStore
      .getState()
      .setSnapshots([{ ...snapshot("codex", 0), tokens: { total: 0 } }]);
    render(
      <AppProvider>
        <ThreadAgentUsageDock threadId="t1" />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Expand agent usage" }));
    expect(screen.getByText("0 tokens")).toBeInTheDocument();
  });

  it("labels cached remote account usage when its host is offline", () => {
    useAppStore.setState({ threads: [{ ...thread, remoteServerId: "remote" }] });
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "remote",
          label: "Host",
          endpoint: "http://127.0.0.1:1234",
          accessToken: "test",
          scopes: ["session:read"],
        },
      ],
      runtime: { remote: { status: "offline", projects: [], threads: [] } },
    });
    const request = useHostUsageStore.getState().begin("remote");
    useHostUsageStore.getState().complete("remote", request, [snapshot("codex", 12.34)]);
    render(
      <AppProvider>
        <ThreadAgentUsageDock threadId="t1" />
      </AppProvider>,
    );
    expect(screen.getByText(/12\.34/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Expand agent usage" }));
    expect(screen.getByText("Host offline. Showing last known usage.")).toBeInTheDocument();
  });
  it("starts thread info collapsed and exposes the selected thread's workspace, branch and session", () => {
    render(
      <AppProvider>
        <ThreadWorkspaceDock threadId="t1" />
      </AppProvider>,
    );
    expect(screen.queryByText("session-one")).not.toBeInTheDocument();
    const header = screen.getByRole("button", { name: "Thread info" });
    expect(header).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(header);
    for (const value of ["Repository", "C:/repo", "C:/repo/worktree", "feature", "session-one"])
      expect(screen.getByText(value)).toBeInTheDocument();
    expect(header).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: "Collapse thread info" }));
    expect(screen.queryByText("session-one")).not.toBeInTheDocument();
  });

  it("renders a plain header button with no hover highlight or HeroUI press effect", () => {
    render(
      <AppProvider>
        <ThreadWorkspaceDock threadId="t1" />
      </AppProvider>,
    );
    const header = screen.getByRole("button", { name: "Thread info" });
    expect(header).toHaveClass("bg-transparent");
    expect(header.className).not.toContain("hover:");
    expect(header.className).not.toContain("button");
    expect(within(header).getByText("Thread info").className).not.toContain("hover:");
  });

  it("wraps header icons in a fixed centered slot so collapsible headers align with static ones", () => {
    render(
      <AppProvider>
        <ThreadWorkspaceDock threadId="t1" />
      </AppProvider>,
    );
    const header = screen.getByRole("button", { name: "Thread info" });
    expect(header.querySelector("svg")?.parentElement).toHaveClass(
      "inline-flex",
      "size-4",
      "items-center",
      "justify-center",
    );
  });

  it("shows the provider icon and compact usage, then expands account details", () => {
    useProviderUsageStore.getState().setSnapshots([
      {
        ...snapshot("codex", 12.34),
        windows: [{ id: "session", label: "Session", usedPercent: 48 }],
      },
      snapshot("claude", 56.78),
    ]);
    const view = render(
      <AppProvider>
        <ThreadAgentUsageDock threadId="t1" />
      </AppProvider>,
    );
    const header = screen.getByRole("button", { name: "Usage" });
    expect(
      within(header).getByRole("img", { name: "Codex" }).querySelector(".poracode-provider-icon"),
    ).toHaveClass("poracode-provider-icon--active");
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(header).toHaveTextContent("Session 48%");
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    fireEvent.click(header);
    expect(header).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("progressbar", { name: "Session" })).toBeInTheDocument();
    expect(screen.getByText(/12\.34/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Collapse agent usage" }));
    expect(header).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/12\.34/)).not.toBeInTheDocument();
    view.rerender(
      <AppProvider>
        <ThreadAgentUsageDock threadId="t2" />
      </AppProvider>,
    );
    expect(within(header).getByRole("img", { name: "Claude" })).toBeInTheDocument();
    expect(header).toHaveTextContent("56.78");
    expect(screen.queryByText(/12\.34/)).not.toBeInTheDocument();
    act(() => useProviderUsageStore.setState({ snapshots: {} }));
    expect(screen.queryByLabelText("Agent usage")).not.toBeInTheDocument();
  });

  it("shows the detailed usage card when hovering the collapsed summary", async () => {
    useProviderUsageStore.getState().setSnapshots([
      {
        ...snapshot("codex", 12.34),
        plan: "ChatGPT Pro 20x",
        windows: [
          { id: "session", label: "Session", usedPercent: 48 },
          { id: "weekly", label: "Weekly", usedPercent: 61 },
        ],
      },
    ]);
    render(
      <AppProvider>
        <ThreadAgentUsageDock threadId="t1" />
      </AppProvider>,
    );
    const header = screen.getByRole("button", { name: "Usage" });
    expect(header.querySelector("[title]")).toBeNull();

    fireEvent.pointerMove(document.body, { pointerType: "mouse" });
    fireEvent.pointerEnter(header.querySelector('[data-slot="tooltip-trigger"]')!, {
      pointerType: "mouse",
    });

    const tooltip = await screen.findByRole("tooltip");
    for (const text of ["Codex", "ChatGPT Pro 20x", "Session", "48%", "Weekly", "61%"]) {
      expect(tooltip).toHaveTextContent(text);
    }

    fireEvent.click(header.querySelector('[data-slot="tooltip-trigger"]')!);
    expect(header).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());
  });

  it("shows reset countdowns and pace estimates alongside account usage bars", () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    useProviderUsageStore.getState().setSnapshots([
      {
        ...snapshot("codex", 0),
        windows: [
          { id: "session-5h", label: "Session (5h)", usedPercent: 19, resetsAt: now + 64 * 60_000 },
          { id: "weekly", label: "Weekly", usedPercent: 6, resetsAt: now + 100 * 60 * 60_000 },
        ],
      },
    ]);
    render(
      <AppProvider>
        <ThreadAgentUsageDock threadId="t1" />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Expand agent usage" }));
    expect(screen.getByRole("progressbar", { name: "Session (5h)" })).toHaveAttribute(
      "aria-valuenow",
      "19",
    );
    expect(screen.getByRole("progressbar", { name: "Weekly" })).toHaveAttribute(
      "aria-valuenow",
      "6",
    );
    expect(screen.getByText(/1h 4m/)).toBeInTheDocument();
    expect(screen.getByText(/4d 4h/)).toBeInTheDocument();
    expect(screen.getByText("≈24% by reset")).toBeInTheDocument();
    expect(screen.getByText("≈15% by reset")).toBeInTheDocument();
    expect(screen.getByText(/\$0\.00/)).toBeInTheDocument();
  });

  it("shows reported zeros without inventing an unknown context limit or cost", () => {
    useAppStore.setState({ runtimeContextByThread: { t1: { usedTokens: 0 } } });
    render(
      <AppProvider>
        <ThreadContextWindowDock threadId="t1" />
      </AppProvider>,
    );
    expect(screen.getByRole("button", { name: "Context window" })).toHaveTextContent("0 tokens");
    expect(screen.queryByText(/limit|Unknown|account usage/)).not.toBeInTheDocument();
  });

  it("shows a circular usage meter when collapsed and provider plan + bars when expanded", () => {
    useProviderUsageStore.getState().setSnapshots([
      {
        ...snapshot("codex", 12.34),
        plan: "Pro",
        windows: [
          { id: "session-5h", label: "Session (5h)", usedPercent: 19 },
          { id: "weekly", label: "Weekly", usedPercent: 6 },
        ],
      },
    ]);
    render(
      <AppProvider>
        <ThreadAgentUsageDock threadId="t1" />
      </AppProvider>,
    );
    const region = screen.getByRole("region", { name: "Agent usage" });
    expect(region).toHaveClass("content-surface");
    const header = within(region).getByRole("button", { name: "Usage" });
    expect(header.querySelectorAll("svg circle").length).toBeGreaterThanOrEqual(4);
    expect(header).toHaveTextContent("19% · 6%");

    fireEvent.click(header);
    expect(within(region).getByText("Codex")).toBeInTheDocument();
    expect(within(region).getByText("Pro")).toBeInTheDocument();
    expect(within(region).getByRole("progressbar", { name: "Session (5h)" })).toBeInTheDocument();
  });

  it("shows a circular context ring and percentage when collapsed and expanded", () => {
    useAppStore.setState({
      runtimeContextByThread: {
        t1: {
          usedTokens: 20000,
          maxTokens: 100000,
          breakdown: [{ id: "messages", label: "Messages", tokens: 20000 }],
        },
      },
    });
    render(
      <AppProvider>
        <ThreadContextWindowDock threadId="t1" />
      </AppProvider>,
    );
    const region = screen.getByRole("region", { name: "Context window" });
    expect(region).toHaveClass("content-surface");
    const header = within(region).getByRole("button", { name: "Context window" });
    expect(header.querySelector('[data-context-ring="true"]')).not.toBeNull();
    expect(header).toHaveTextContent("20%");
    expect(header).toHaveAccessibleDescription(/20K \/ 100K tokens/);

    fireEvent.click(header);
    expect(within(region).getByText("20%")).toBeInTheDocument();
  });

  it("copies thread metadata values from the expanded thread info card", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    render(
      <AppProvider>
        <ThreadWorkspaceDock threadId="t1" />
      </AppProvider>,
    );
    const region = screen.getByRole("region", { name: "Thread info" });
    expect(region).toHaveClass("content-surface");
    fireEvent.click(within(region).getByRole("button", { name: "Thread info" }));
    const copyButtons = within(region).getAllByRole("button", { name: "Copy" });
    expect(copyButtons.length).toBeGreaterThanOrEqual(4);
    await act(async () => {
      fireEvent.click(copyButtons[0]!);
    });
    expect(writeText).toHaveBeenCalledWith("feature");
  });

  it("does not use local account usage for a remote thread or a different agent profile", () => {
    useProviderUsageStore.getState().setSnapshots([snapshot("codex", 12.34)]);
    useAppStore.setState({
      threads: [
        { ...thread, remoteServerId: "remote" },
        { ...thread, id: "profile", agentInstanceId: "work" },
      ],
    });
    const view = render(
      <AppProvider>
        <ThreadAgentUsageDock threadId="t1" />
      </AppProvider>,
    );
    expect(screen.queryByLabelText("Agent usage")).not.toBeInTheDocument();
    view.rerender(
      <AppProvider>
        <ThreadAgentUsageDock threadId="profile" />
      </AppProvider>,
    );
    expect(screen.queryByLabelText("Agent usage")).not.toBeInTheDocument();
  });

  it("renders ContextUsageRing tones for normal, warning, danger, unknown, and clamps values >100%", () => {
    const { container, rerender } = render(<ContextUsageRing percent={undefined} />);
    const ring = () => container.querySelector('[data-context-ring="true"]')!;
    expect(ring()).toHaveAttribute("data-tone", "unknown");
    expect(ring().querySelectorAll("circle")).toHaveLength(1);

    rerender(<ContextUsageRing percent={45} />);
    expect(ring()).toHaveAttribute("data-tone", "normal");

    rerender(<ContextUsageRing percent={75} />);
    expect(ring()).toHaveAttribute("data-tone", "warning");

    rerender(<ContextUsageRing percent={125} />);
    expect(ring()).toHaveAttribute("data-tone", "danger");
    const circles = ring().querySelectorAll("circle");
    expect(circles).toHaveLength(2);
    const dasharray = circles[1]!.getAttribute("stroke-dasharray") ?? "";
    const [progress, circumference] = dasharray.split(" ").map(Number);
    expect(progress).toBeCloseTo(circumference!, 5);
  });

  it("keeps linked pull requests out of ThreadWorkspaceDock", () => {
    useGitStore.setState({ prData: {}, prDetails: {} });
    useAppStore.setState({
      threads: [
        {
          ...thread,
          pullRequests: [
            {
              projectId: "p1",
              repository: "owner/repo",
              number: 6,
              url: "https://example.test/pr/6",
              source: "manual",
              title: "Linked PR 6",
              state: "open",
              isDraft: false,
              isInMergeQueue: true,
              mergeQueue: { state: "awaiting-checks", position: 1 },
              linkedAt: "2026-10-19",
              updatedAt: "2026-10-19",
            },
          ],
        },
      ],
    });

    render(
      <AppProvider>
        <ThreadWorkspaceDock threadId="t1" />
      </AppProvider>,
    );
    const info = within(screen.getByRole("region", { name: "Thread info" }));
    fireEvent.click(info.getByRole("button", { name: "Thread info" }));

    expect(info.getByText("Repository")).toBeInTheDocument();
    expect(info.queryByText("Pull requests")).toBeNull();
    expect(info.queryByText("Linked PR 6")).toBeNull();
  });
});
