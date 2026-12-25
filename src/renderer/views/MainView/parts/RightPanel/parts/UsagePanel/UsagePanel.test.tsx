import type { ReactNode } from "react";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useUsageScopeStore } from "@/renderer/state/usageScopeStore";
import { useProviderUsage, useProviderUsageStore } from "@/renderer/state/providerUsageStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useHostUsageStore } from "@/renderer/state/hostUsageStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { fetchHostUsage } from "@/renderer/components/providers/hostUsage";
import { UsagePanelHeaderActions } from "./parts/UsagePanelHeaderActions";
import { floatingBubblePillClass } from "@/renderer/components/layout/floatingGlass";
import { UsagePanel } from "./UsagePanel";

const session = vi.hoisted(() => ({ remote: false, compact: false }));
const bridge = vi.hoisted(() => ({
  getProviderUsage: vi.fn<() => Promise<{ snapshots: []; fromCache: boolean }>>(),
  refreshProviderUsage: vi.fn<() => Promise<{ snapshots: []; fromCache: boolean }>>(),
  getUsageLoginState: vi.fn<() => Promise<{ stored: Record<string, boolean> }>>(),
}));
vi.mock("@/renderer/bridge", () => ({
  isRemoteSession: () => session.remote,
  readBridge: () => bridge,
}));
vi.mock("@/renderer/adaptiveLayout", () => ({ useCompactLayout: () => session.compact }));
vi.mock("@/renderer/state/remoteServersStore", async () => {
  const { create } = await import("zustand");
  return {
    useRemoteServersStore: create(() => ({ servers: [], runtime: {} })),
    selectBrowserBridgeServer: () => undefined,
  };
});
vi.mock("@/renderer/components/common/RemoteServerPicker", () => ({
  RemoteServerPicker: (props: {
    onChange: (id: string | null) => void;
    detail?: ReactNode;
    buttonClassName?: string;
  }) => (
    <>
      <button
        type="button"
        data-testid="picker-trigger"
        className={props.buttonClassName}
        onClick={() => props.onChange(null)}
      >
        Current host
      </button>
      {props.detail ? <span data-testid="picker-detail">{props.detail}</span> : null}
    </>
  ),
}));
vi.mock("@/renderer/hooks/useScrollFade", () => ({
  useScrollFade: () => ({ setScrollContainer: () => {}, scrollFadeStyle: {} }),
}));
vi.mock("@/renderer/components/layout/MobilePageHeaderActions", () => ({
  MobilePageHeaderActions: (props: { children: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("@/renderer/components/mobileComposer/MobileCircleButton", () => ({
  MobileCircleButton: () => <span />,
}));
const cardRendered = vi.hoisted(() => vi.fn<(id: string) => void>());
vi.mock("./parts/UsageProviderCard", () => ({
  UsageProviderCard: ({
    id,
    label,
    draggable,
    footer,
  }: {
    id: string;
    label: string;
    draggable?: boolean;
    footer?: ReactNode;
  }) => {
    const usage = useProviderUsage(id);
    cardRendered(id);
    return (
      <span
        data-testid={`usage-card-${id}`}
        data-usage-provider-id={id}
        data-label={label}
        data-draggable={String(draggable ?? true)}
      >
        {usage?.windows[0]?.usedPercent}
        {footer ? <span data-testid={`usage-card-footer-${id}`}>{footer}</span> : null}
      </span>
    );
  },
}));
vi.mock("@/renderer/components/providers/hostUsage", () => ({
  fetchHostUsage: vi.fn<typeof fetchHostUsage>(),
}));
vi.mock("@dnd-kit/react/sortable", () => ({
  useSortable: () => ({ ref: () => {}, handleRef: () => {}, isDragging: false }),
  isSortable: () => true,
}));
const drag = vi.hoisted(() => ({ end: undefined as ((event: unknown) => void) | undefined }));
vi.mock("@dnd-kit/react", () => ({
  DragDropProvider: (props: { children: ReactNode; onDragEnd: (event: unknown) => void }) => {
    drag.end = props.onDragEnd;
    return <div>{props.children}</div>;
  },
  KeyboardSensor: { configure: () => ({}) },
  PointerSensor: { configure: () => ({}) },
}));

describe("usage panel host ownership", () => {
  it("scrolls to sidebar selections after data arrives and handles repeated clicks without reordering", async () => {
    const scroll = vi.fn<HTMLElement["scrollIntoView"]>();
    const originalScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scroll;
    try {
      useUsageScopeStore.setState({ desktopId: "a", revealRequest: null });
      const view = render(<UsagePanel />);
      act(() => useUsageScopeStore.getState().revealProvider("second"));
      expect(scroll).not.toHaveBeenCalled();
      act(() => {
        const store = useHostUsageStore.getState();
        store.complete(
          "a",
          store.begin("a"),
          ["first", "second"].map((providerId) => ({
            providerId,
            status: "ok",
            windows: [],
            fetchedAt: Date.now(),
          })),
        );
      });
      await waitFor(() => expect(scroll).toHaveBeenCalledOnce());
      expect((scroll.mock.contexts[0] as HTMLElement).dataset.usageProviderId).toBe("second");
      expect(scroll).toHaveBeenLastCalledWith({ block: "nearest" });
      expect(
        [...view.container.querySelectorAll<HTMLElement>("[data-usage-provider-id]")].map(
          (element) => element.dataset.usageProviderId,
        ),
      ).toEqual(["first", "second"]);
      act(() => useUsageScopeStore.getState().revealProvider("second"));
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(2));
      expect(screen.queryByRole("region", { name: "Current" })).toBeNull();
      act(() => useUsageScopeStore.getState().revealProvider("second"));
      view.unmount();
      expect(useUsageScopeStore.getState().revealRequest).toEqual({ providerId: "second" });
      render(<UsagePanel />);
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(3));
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScroll;
    }
  });
  it("keeps sidebar usage live while hidden cards pause, then reveals current data without refetching", async () => {
    vi.useFakeTimers();
    try {
      const snapshot = {
        providerId: "codex",
        status: "ok" as const,
        fetchedAt: Date.now(),
        windows: [{ id: "session", label: "Session", usedPercent: 20 }],
      };
      bridge.getProviderUsage.mockResolvedValue({ snapshots: [], fromCache: true });
      function SidebarUsage() {
        const usage = useProviderUsage("codex");
        return <span data-testid="sidebar-usage">{usage?.windows[0]?.usedPercent}</span>;
      }
      const view = render(
        <>
          <SidebarUsage />
          <UsagePanel visible />
        </>,
      );
      await act(async () => {});
      act(() => {
        useProviderUsageStore.getState().mergeSnapshot(snapshot);
        useUsageScopeStore.setState({ preferredProviderId: "codex" });
      });
      expect(screen.getByTestId("usage-card-codex")).toHaveTextContent("20");
      const card = screen.getByTestId("usage-card-codex");
      view.rerender(
        <>
          <SidebarUsage />
          <UsagePanel visible={false} />
        </>,
      );
      await act(() => vi.advanceTimersByTime(120));
      cardRendered.mockClear();
      const reads = bridge.getProviderUsage.mock.calls.length;
      act(() =>
        useProviderUsageStore.getState().mergeSnapshot({
          ...snapshot,
          fetchedAt: Date.now(),
          windows: [{ ...snapshot.windows[0]!, usedPercent: 80 }],
        }),
      );
      expect(screen.getByTestId("sidebar-usage")).toHaveTextContent("80");
      expect(card).toHaveTextContent("20");
      expect(cardRendered).not.toHaveBeenCalled();
      expect(useUsageScopeStore.getState().preferredProviderId).toBe("codex");
      view.rerender(
        <>
          <SidebarUsage />
          <UsagePanel visible />
        </>,
      );
      expect(screen.getByTestId("usage-card-codex")).toBe(card);
      expect(card).toHaveTextContent("80");
      expect(bridge.getProviderUsage).toHaveBeenCalledTimes(reads);
      expect(useUsageScopeStore.getState().preferredProviderId).toBe("codex");
    } finally {
      vi.useRealTimers();
    }
  });

  beforeEach(() => {
    session.remote = false;
    useHostUsageStore.setState({ hosts: {} });
    useSharedSettings.setState((state) => ({
      usage: {
        ...state.usage,
        providerOrder: [],
        collapsedProviders: [],
        disabledProviders: [],
        showEstimatedCost: true,
      },
    }));
    useRemoteServersStore.setState({
      runtime: {
        a: { status: "online", projects: [], threads: [] },
        b: { status: "online", projects: [], threads: [] },
      },
    });
    session.compact = false;
    useUsageScopeStore.setState({
      desktopId: null,
      refreshVersion: 0,
      preferredProviderId: null,
      revealRequest: null,
    });
    useRemoteServersStore.setState({
      servers: ["a", "b"].map((connectionId) => ({
        connectionId,
        desktopId: connectionId,
        label: connectionId,
        endpoint: `https://${connectionId}.test`,
        accessToken: "fixture",
        scopes: ["session:read", "session:operate"],
      })),
    });
    useProviderUsageStore.setState({
      snapshots: {
        provider: {
          providerId: "provider",
          status: "ok",
          windows: [],
          fetchedAt: 1,
          authenticatedAs: "device-account",
        },
      },
    });
    bridge.getProviderUsage.mockResolvedValue({ snapshots: [], fromCache: true });
    bridge.refreshProviderUsage.mockResolvedValue({ snapshots: [], fromCache: false });
    bridge.getUsageLoginState.mockResolvedValue({ stored: {} });
  });
  afterEach(cleanup);

  it("uses scoped remote data for host changes and preserves the device account store", async () => {
    useUsageScopeStore.setState({ desktopId: "a" });
    render(<UsagePanel />);
    expect(fetchHostUsage).toHaveBeenCalledWith("a");
    await act(async () => {
      useUsageScopeStore.getState().setDesktopId("b");
    });
    expect(fetchHostUsage).toHaveBeenCalledWith("b");
    expect(bridge.getProviderUsage).not.toHaveBeenCalled();
    expect(bridge.getUsageLoginState).not.toHaveBeenCalled();
    expect(useProviderUsageStore.getState().snapshots.provider?.authenticatedAs).toBe(
      "device-account",
    );
  });

  it("passes explicit browser refresh and compact live-open intent to the scoped view", async () => {
    session.remote = true;
    session.compact = true;
    render(<UsagePanel />);
    expect(fetchHostUsage).toHaveBeenCalledWith("a", true, { force: true });
    await act(async () => {
      useUsageScopeStore.getState().requestRefresh();
    });
    expect(fetchHostUsage).toHaveBeenLastCalledWith("a", true, { force: true });
    expect(bridge.refreshProviderUsage).not.toHaveBeenCalled();
  });

  it("does not fall back to device data when a selected remote was removed", () => {
    useUsageScopeStore.setState({ desktopId: "retired" });
    render(<UsagePanel />);
    expect(screen.getByText("This host is no longer configured.")).toBeTruthy();
    expect(bridge.getProviderUsage).not.toHaveBeenCalled();
  });

  it("keeps local usage reachable after removal of the final remote", async () => {
    useUsageScopeStore.setState({ desktopId: "a" });
    render(<UsagePanel />);
    await act(async () => {
      useRemoteServersStore.setState({ servers: [], runtime: {} });
    });
    expect(fetchHostUsage).toHaveBeenCalledWith("a");
    fireEvent.click(screen.getByRole("button", { name: "Current host" }));
    expect(screen.queryByText("This host is no longer configured.")).toBeNull();
    expect(bridge.getProviderUsage).toHaveBeenCalled();
  });
  it("folds the refresh time into the desktop connection picker", () => {
    useUsageScopeStore.setState({ desktopId: "a" });
    const store = useHostUsageStore.getState();
    store.complete("a", store.begin("a"), [
      { providerId: "provider", status: "ok", windows: [], fetchedAt: Date.now() },
    ]);
    render(<UsagePanel />);
    expect(screen.getByTestId("picker-detail").textContent).toBe("just now");
    expect(screen.queryByText(/^Updated /)).toBeNull();
  });

  it("styles the desktop connection picker as a composer bubble", () => {
    useUsageScopeStore.setState({ desktopId: "a" });
    const store = useHostUsageStore.getState();
    store.complete("a", store.begin("a"), [
      { providerId: "provider", status: "ok", windows: [], fetchedAt: Date.now() },
    ]);
    render(<UsagePanel />);
    expect(screen.getByTestId("picker-trigger").className).toContain(floatingBubblePillClass);
  });
  it("shows only the refresh time when no connection picker is available", () => {
    useRemoteServersStore.setState({ servers: [], runtime: {} });
    useProviderUsageStore.setState({
      snapshots: {
        claude: { providerId: "claude", status: "ok", windows: [], fetchedAt: Date.now() },
      },
    });
    render(<UsagePanel />);
    expect(screen.queryByRole("button", { name: "Current host" })).toBeNull();
    expect(screen.getByText("Updated just now")).toBeTruthy();
  });

  it.each([false, true])(
    "retains card meters, credits, cost, current grouping, collapse and ordering (compact=%s)",
    async (compact) => {
      session.compact = compact;
      useUsageScopeStore.setState({ desktopId: "a", preferredProviderId: "provider" });
      const store = useHostUsageStore.getState();
      store.complete("a", store.begin("a"), [
        {
          providerId: "provider",
          authenticatedAs: "remote-account",
          status: "ok",
          fetchedAt: Date.now(),
          windows: [
            {
              id: "weekly",
              label: "Weekly",
              usedPercent: 42,
              resetsAt: Date.now() + 24 * 60 * 60_000,
            },
          ],
          credits: { balance: 19, label: "Fixture credits" },
          cost: { amount: 12.34, currency: "USD", period: "30d", estimated: false },
        },
        { providerId: "other", status: "ok", windows: [], fetchedAt: Date.now() },
        { providerId: "third", status: "ok", windows: [], fetchedAt: Date.now() },
      ]);
      render(<UsagePanel />);
      expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("42");
      expect(screen.getByText("Fixture credits")).toBeTruthy();
      expect(screen.getByText(/% by reset/)).toBeTruthy();
      expect(screen.getByText(/12.34/)).toBeTruthy();
      expect(screen.getByText("remote-account")).toBeTruthy();
      expect(screen.getByRole("region", { name: "Current" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: /^Reorder / })).toBeNull();
      expect(screen.getAllByRole("button", { name: "Collapse provider" })[0]).not.toHaveClass(
        "cursor-grab",
      );
      expect(screen.getAllByRole("button", { name: "Collapse other" })[0]).toHaveClass(
        "cursor-grab",
      );
      expect(screen.queryByRole("button", { name: /Sign (in|out)/ })).toBeNull();
      expect(screen.queryByPlaceholderText(/API key/)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Refresh provider" }));
      expect(fetchHostUsage).toHaveBeenLastCalledWith("a", true, {
        providerIds: ["provider"],
        force: true,
      });
      fireEvent.click(screen.getAllByRole("button", { name: "Collapse provider" })[0]!);
      expect(useSharedSettings.getState().usage.collapsedProviders).toContain("provider");
      expect(screen.queryByRole("progressbar")).toBeNull();
      expect(screen.getAllByRole("button", { name: "Expand provider" })).toHaveLength(2);
      act(() =>
        drag.end?.({ canceled: false, operation: { source: { initialIndex: 0, index: 1 } } }),
      );
      expect(useSharedSettings.getState().usage.providerOrder).toEqual([
        "provider",
        "third",
        "other",
      ]);
      expect(useProviderUsageStore.getState().snapshots.provider?.authenticatedAs).toBe(
        "device-account",
      );
    },
  );
  it("renders cost-only and credit-only remote cards without falsely reporting no windows", () => {
    useUsageScopeStore.setState({ desktopId: "a" });
    const store = useHostUsageStore.getState();
    store.complete("a", store.begin("a"), [
      {
        providerId: "cost-only",
        status: "ok",
        windows: [],
        fetchedAt: Date.now(),
        cost: { amount: 9.87, currency: "USD", period: "cycle", estimated: false },
      },
      {
        providerId: "credit-only",
        status: "ok",
        windows: [],
        fetchedAt: Date.now(),
        credits: { balance: 12, label: "Only credits" },
      },
    ]);
    render(<UsagePanel />);
    expect(screen.getByText(/9.87/)).toBeTruthy();
    expect(screen.getByText("Only credits")).toBeTruthy();
    expect(screen.queryByText("No windows reported")).toBeNull();
  });

  it("keeps header refresh idle during reads, shows real collection pending, and denies a viewer", () => {
    useUsageScopeStore.setState({ desktopId: "a" });
    render(<UsagePanelHeaderActions dragControlClass="" />);
    const store = useHostUsageStore.getState();
    act(() => {
      store.begin("a");
    });
    expect(screen.getByTitle("Refresh").hasAttribute("disabled")).toBe(false);
    expect(screen.getByTitle("Refresh").querySelector(".animate-spin")).toBeNull();
    act(() => {
      store.begin("a", true);
    });
    expect(screen.getByTitle("Refresh").hasAttribute("disabled")).toBe(true);
    expect(screen.getByTitle("Refresh").querySelector(".animate-spin")).toBeTruthy();
    act(() => {
      store.invalidate("a");
      useRemoteServersStore.setState((state) => ({
        servers: state.servers.map((server) => ({ ...server, scopes: ["session:read"] })),
      }));
    });
    expect(screen.getByTitle("Refresh").hasAttribute("disabled")).toBe(true);
  });

  it("renders unified Grok Build profile accounts as flat draggable cards without duplicates or SDK/ACP labels", () => {
    useUsageScopeStore.setState({ desktopId: "a" });
    useSharedSettings.setState((state) => ({
      usage: { ...state.usage, providerOrder: ["grok", "grok:work", "codex"] },
    }));
    const store = useHostUsageStore.getState();
    store.complete("a", store.begin("a"), [
      {
        providerId: "grok",
        status: "ok",
        plan: "Grok Build Team",
        windows: [],
        fetchedAt: Date.now(),
      },
      {
        providerId: "grok:work",
        status: "ok",
        plan: "Grok Build Team",
        windows: [],
        fetchedAt: Date.now(),
      },
      { providerId: "codex", status: "ok", windows: [], fetchedAt: Date.now() },
    ]);
    useRemoteServersStore.setState({
      runtime: {
        ...useRemoteServersStore.getState().runtime,
        a: {
          ...useRemoteServersStore.getState().runtime.a!,
          agentStatuses: {
            windows: [
              {
                kind: "grok:work",
                label: "Grok Build Work",
                installed: true,
                authState: "authenticated",
                capabilities: {} as never,
              },
            ],
            wsl: [],
            updatedAt: "2026-12-12T00:00:00.000Z",
          },
        },
      },
    });

    const { container } = render(<UsagePanel />);

    expect(container.querySelectorAll("h3")).toHaveLength(0);
    expect(screen.getByText("Grok Build")).toBeInTheDocument();
    expect(screen.getByText("Grok Build Work")).toBeInTheDocument();
    expect(screen.getByText("Codex")).toBeInTheDocument();
    expect(screen.queryByText(/\b(SDK|CLI|ACP|Windows)\b/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Reorder / })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Collapse Grok Build" })[0]).toHaveClass(
      "cursor-grab",
    );
    expect(screen.getAllByRole("button", { name: "Collapse Grok Build Work" })[0]).toHaveClass(
      "cursor-grab",
    );
    expect(screen.getAllByRole("button", { name: "Collapse Codex" })[0]).toHaveClass("cursor-grab");

    act(() =>
      drag.end?.({ canceled: false, operation: { source: { initialIndex: 1, index: 2 } } }),
    );
    expect(useSharedSettings.getState().usage.providerOrder).toEqual([
      "grok",
      "codex",
      "grok:work",
    ]);
  });

  it("keeps local Grok Build profile cards flat (1 per profile) and reorders exact flat indices", async () => {
    useSharedSettings.setState((state) => ({
      agentInstances: {
        work: {
          id: "work",
          driver: "grok",
          displayName: "Work",
          environment: { CURSOR_API_KEY: { value: "lc-redacted", sensitive: true } },
        },
      },
      usage: { ...state.usage, providerOrder: ["grok", "grok:work", "codex"] },
    }));
    const localSnapshots = {
      grok: {
        providerId: "grok",
        status: "ok" as const,
        plan: "Grok Build Team",
        windows: [],
        fetchedAt: 1,
      },
      "grok:work": {
        providerId: "grok:work",
        status: "ok" as const,
        plan: "Grok Build Team",
        windows: [],
        fetchedAt: 1,
      },
      codex: { providerId: "codex", status: "ok" as const, windows: [], fetchedAt: 1 },
    };
    useProviderUsageStore.setState({ snapshots: localSnapshots });
    bridge.getProviderUsage.mockResolvedValueOnce({
      snapshots: Object.values(localSnapshots) as never,
      fromCache: true,
    });

    const { container } = render(<UsagePanel />);
    await act(async () => {});

    expect(container.querySelectorAll("h3")).toHaveLength(0);
    const grokCards = [...container.querySelectorAll("[data-testid]")].filter((el) =>
      el.getAttribute("data-testid")?.match(/^usage-card-(?:grok|cursor)/),
    );
    expect(grokCards.map((el) => el.getAttribute("data-testid"))).toEqual([
      "usage-card-grok",
      "usage-card-grok:work",
    ]);
    const baseCard = screen.getByTestId("usage-card-grok");
    const workCard = screen.getByTestId("usage-card-grok:work");
    expect(baseCard).toHaveAttribute("data-label", "Grok Build");
    expect(baseCard).toHaveAttribute("data-draggable", "true");
    expect(workCard).toHaveAttribute("data-label", "Grok Build Work");
    expect(workCard).toHaveAttribute("data-draggable", "true");

    act(() =>
      drag.end?.({ canceled: false, operation: { source: { initialIndex: 0, index: 2 } } }),
    );
    expect(useSharedSettings.getState().usage.providerOrder.slice(0, 3)).toEqual([
      "grok:work",
      "codex",
      "grok",
    ]);
  });

  it("shows a per-card updated footer only for healthy providers lagging at least 2m behind the panel timestamp", async () => {
    const now = Date.now();
    const freshAt = now - 10_000;
    const withinThresholdAt = freshAt - 119_000;
    const staleAt = now - 12 * 60_000;
    const snapshots = {
      claude: { providerId: "claude", status: "ok" as const, windows: [], fetchedAt: freshAt },
      codex: {
        providerId: "codex",
        status: "ok" as const,
        windows: [],
        fetchedAt: withinThresholdAt,
      },
      muse: { providerId: "muse", status: "ok" as const, windows: [], fetchedAt: staleAt },
      grok: {
        providerId: "grok",
        status: "error" as const,
        error: "HTTP 503",
        windows: [],
        fetchedAt: staleAt,
      },
    };
    useSharedSettings.setState((state) => ({
      usage: { ...state.usage, providerOrder: ["claude", "codex", "muse", "grok"] },
    }));
    useProviderUsageStore.setState({ snapshots });
    bridge.getProviderUsage.mockResolvedValueOnce({
      snapshots: Object.values(snapshots) as never,
      fromCache: true,
    });

    render(<UsagePanel />);
    await act(async () => {});

    expect(screen.queryByTestId("usage-card-footer-claude")).toBeNull();
    expect(screen.queryByTestId("usage-card-footer-codex")).toBeNull();
    expect(screen.queryByTestId("usage-card-footer-grok")).toBeNull();
    expect(screen.getByTestId("usage-card-footer-muse")).toHaveTextContent(/Updated 12m ago/);
  });

  it("shows the per-card updated footer through real UsageProviderCardView on remote hosts", () => {
    const now = Date.now();
    const freshAt = now - 10_000;
    const staleAt = now - 12 * 60_000;
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "remote-a",
          label: "Remote A",
          scopes: ["session:read", "session:operate"],
        } as never,
      ],
      runtime: { "remote-a": { status: "online" } as never },
    });
    useUsageScopeStore.setState({ desktopId: "remote-a" });
    const store = useHostUsageStore.getState();
    store.complete("remote-a", store.begin("remote-a"), [
      {
        providerId: "claude",
        status: "ok",
        windows: [{ id: "session-5h", label: "Session (5h)", usedPercent: 10 }],
        fetchedAt: freshAt,
      },
      {
        providerId: "muse",
        status: "ok",
        windows: [{ id: "session-5h", label: "Session (5h)", usedPercent: 20 }],
        fetchedAt: staleAt,
      },
    ]);

    render(<UsagePanel />);

    expect(screen.getAllByText(/Updated 12m ago/)).toHaveLength(1);
  });
});
