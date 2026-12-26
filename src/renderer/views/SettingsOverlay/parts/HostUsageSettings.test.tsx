import type { ReactNode } from "react";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import { useHostUsageStore } from "@/renderer/state/hostUsageStore";
import { fetchHostUsage } from "@/renderer/components/providers/hostUsage";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { HostUsageStatus, useHostUsageView } from "@/renderer/components/providers/HostUsageView";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { HostUsageSettings } from "./HostUsageSettings";

vi.mock("@/renderer/state/remoteServersStore", async () => {
  const { create } = await import("zustand");
  return { useRemoteServersStore: create(() => ({ servers: [], runtime: {} })) };
});
vi.mock("@/renderer/components/providers/hostUsage", () => ({
  fetchHostUsage: vi.fn<typeof fetchHostUsage>(),
}));
vi.mock("@/renderer/components/common", () => ({
  ToggleSwitch: (props: {
    "aria-label": string;
    isSelected: boolean;
    onChange: (value: boolean) => void;
  }) => (
    <input
      type="checkbox"
      aria-label={props["aria-label"]}
      checked={props.isSelected}
      onChange={(event) => props.onChange(event.target.checked)}
    />
  ),
  Button: (props: {
    children: ReactNode;
    isDisabled?: boolean;
    onPress: () => void;
    "aria-label": string;
  }) => (
    <button
      type="button"
      aria-label={props["aria-label"]}
      disabled={props.isDisabled}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
  Select: (props: {
    "aria-label"?: string;
    options: { id: string; label: string }[];
    value?: string | null;
    onChange?: (value: string) => void;
  }) => (
    <select
      aria-label={props["aria-label"]}
      value={props.value ?? ""}
      onChange={(event) => props.onChange?.(event.target.value)}
    >
      {props.options.map((option) => (
        <option key={option.id} value={option.id}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));
vi.mock("@/renderer/components/providers/ProviderUsageCircle", () => ({
  ProviderUsageCircle: () => <span />,
}));
vi.mock("@dnd-kit/react/sortable", () => ({
  useSortable: () => ({ ref: () => {}, handleRef: () => {}, isDragging: false }),
}));
vi.mock("./SettingsForm", () => ({
  SettingRow: (props: { children: ReactNode }) => <div>{props.children}</div>,
  SettingsGroup: (props: { children: ReactNode }) => <div>{props.children}</div>,
  SettingsSection: (props: {
    title?: ReactNode;
    description?: ReactNode;
    actions?: ReactNode;
    children?: ReactNode;
  }) => (
    <section>
      <h2>{props.title}</h2>
      {props.description ? <p>{props.description}</p> : null}
      {props.actions}
      {props.children}
    </section>
  ),
  SettingsScopeSection: (props: { title?: ReactNode; badge?: string; children?: ReactNode }) => (
    <section>
      <h2>{props.title}</h2>
      {props.badge ? <span>{props.badge}</span> : null}
      {props.children}
    </section>
  ),
  SettingsPage: (props: { children: ReactNode; actions: ReactNode }) => (
    <div>
      {props.actions}
      {props.children}
    </div>
  ),
}));

function Controller(props: { liveOnOpen?: boolean; refreshVersion?: number }) {
  const view = useHostUsageView("connection", props.refreshVersion, props.liveOnOpen);
  return <HostUsageStatus view={view} />;
}

describe("remote usage settings", () => {
  beforeEach(() => {
    useSharedSettings.setState((state) => ({
      agentInstances: {
        owner: {
          id: "owner",
          driver: "claude",
          displayName: "Owner",
          config: { configDir: "/tmp/owner-profile-fixture" },
        },
      },
      usage: {
        ...state.usage,
        sidebarHiddenProviders: [],
        showEstimatedCost: false,
        collapsedProviders: [],
      },
    }));
    useRemoteServersStore.setState({
      servers: [
        {
          desktopId: "host",
          connectionId: "connection",
          endpoint: "https://host.test",
          label: "Host",
          accessToken: "fixture",
          scopes: ["session:read", "session:operate"],
        },
      ],
      runtime: { connection: { status: "online", projects: [], threads: [] } },
    });
    useHostUsageStore.setState({ hosts: {} });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  function seed() {
    const store = useHostUsageStore.getState();
    store.complete("connection", store.begin("connection"), [
      {
        providerId: "provider:profile",
        authenticatedAs: "host-account",
        status: "ok",
        windows: [],
        fetchedAt: Date.now() - 300_000,
      },
    ]);
  }

  it("shows the owning account without a stale prompt and refreshes the requested provider", () => {
    seed();
    render(<HostUsageSettings connectionId="connection" selector={<span>Host selector</span>} />);
    expect(screen.getByText("host-account")).toBeTruthy();
    expect(screen.queryByText(/Usage is stale/)).toBeNull();
    expect(screen.queryByText(/Credentials stay on the host/)).toBeNull();
    expect(screen.getByRole("button", { name: "About usage" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Browser sign-in" })).toBeNull();
    expect(screen.queryByPlaceholderText(/API key/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Refresh provider:profile" }));
    expect(fetchHostUsage).toHaveBeenLastCalledWith("connection", true, {
      providerIds: ["provider:profile"],
      force: true,
    });
  });

  it("keeps last-known values visible offline and permits an explicit reconnect probe", () => {
    seed();
    useRemoteServersStore.setState({
      runtime: { connection: { status: "offline", projects: [], threads: [] } },
    });
    render(<HostUsageSettings connectionId="connection" selector={null} />);
    expect(screen.getByText(/Host offline/)).toBeTruthy();
    expect(screen.getByText("host-account")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Refresh$/ }));
    expect(fetchHostUsage).toHaveBeenLastCalledWith("connection", true, { force: true });
  });

  it("disables collection for a viewer and explains the permission", () => {
    const server = useRemoteServersStore.getState().servers[0]!;
    useRemoteServersStore.setState({ servers: [{ ...server, scopes: ["session:read"] }] });
    render(<HostUsageSettings connectionId="connection" selector={null} />);
    expect(screen.getByRole("button", { name: /^Refresh$/ }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/permission to refresh usage/)).toBeTruthy();
  });

  it("renders reported quota windows without an empty-window status", () => {
    const store = useHostUsageStore.getState();
    store.complete("connection", store.begin("connection"), [
      {
        providerId: "provider",
        status: "ok",
        windows: [{ id: "session-5h", label: "Session", usedPercent: 42 }],
        fetchedAt: Date.now(),
      },
    ]);
    render(<HostUsageSettings connectionId="connection" selector={null} />);
    expect(screen.queryByText("No windows reported")).toBeNull();
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("42");
  });

  it("performs live refresh from the embedded panel and observes header refresh requests", () => {
    const { rerender } = render(<Controller liveOnOpen />);
    expect(fetchHostUsage).toHaveBeenCalledWith("connection", true, { force: true });
    rerender(<Controller refreshVersion={1} />);
    expect(fetchHostUsage).toHaveBeenLastCalledWith("connection", true, { force: true });
  });

  it.each(["offline", "error"] as const)(
    "retries an empty embedded %s host on explicit refresh",
    (status) => {
      useRemoteServersStore.setState({
        runtime: { connection: { status, projects: [], threads: [] } },
      });
      const { rerender } = render(<Controller />);
      expect(fetchHostUsage).not.toHaveBeenCalled();
      rerender(<Controller refreshVersion={1} />);
      expect(fetchHostUsage).toHaveBeenLastCalledWith("connection", true, { force: true });
    },
  );

  it("does not expose previously loaded data when the grant cannot read usage", () => {
    seed();
    const server = useRemoteServersStore.getState().servers[0]!;
    useRemoteServersStore.setState({ servers: [{ ...server, scopes: [] }] });
    render(<HostUsageSettings connectionId="connection" selector={null} />);
    expect(screen.queryByText("host-account")).toBeNull();
    expect(screen.getByText(/permission to read usage/)).toBeTruthy();
  });

  it("distinguishes a reachable host error from offline transport", () => {
    seed();
    useRemoteServersStore.setState({
      runtime: { connection: { status: "error", projects: [], threads: [] } },
    });
    render(<HostUsageSettings connectionId="connection" selector={null} />);
    expect(screen.getByText(/Could not load usage/)).toBeTruthy();
    expect(screen.queryByText(/Host offline/)).toBeNull();
  });
  it("starts with loading rather than an empty-data flash, and labels an empty offline host accurately", () => {
    const { unmount } = render(<HostUsageSettings connectionId="connection" selector={null} />);
    expect(screen.getByText("Loading usage…")).toBeTruthy();
    expect(screen.queryByText("No usage data yet.")).toBeNull();
    unmount();
    useRemoteServersStore.setState({
      runtime: { connection: { status: "offline", projects: [], threads: [] } },
    });
    render(<HostUsageSettings connectionId="connection" selector={null} />);
    expect(screen.getByText("Host offline. No cached usage is available.")).toBeTruthy();
    expect(screen.queryByText(/Showing last known/)).toBeNull();
  });

  it("keeps explicit refresh usable during cache reads and automatically reads updated usage", () => {
    vi.useFakeTimers();
    seed();
    render(<HostUsageSettings connectionId="connection" selector={null} />);
    const store = useHostUsageStore.getState();
    act(() => {
      store.begin("connection");
    });
    expect(screen.getByRole("button", { name: /^Refresh$/ }).hasAttribute("disabled")).toBe(false);
    expect(
      screen.getByRole("button", { name: /^Refresh$/ }).querySelector(".animate-spin"),
    ).toBeNull();
    act(() => {
      store.complete("connection", useHostUsageStore.getState().hosts.connection!.request, []);
    });
    vi.mocked(fetchHostUsage).mockClear();
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(fetchHostUsage).toHaveBeenCalledExactlyOnceWith("connection");
    act(() => {
      store.begin("connection", true);
    });
    expect(screen.getByRole("button", { name: /^Refresh$/ }).hasAttribute("disabled")).toBe(true);
  });

  it("explains unsupported refresh as an update-host requirement", () => {
    seed();
    const store = useHostUsageStore.getState();
    store.fail("connection", store.begin("connection", true), true);
    render(<HostUsageSettings connectionId="connection" selector={null} />);
    expect(screen.getByText(/Update this host to refresh usage remotely/)).toBeTruthy();
  });
  it("keeps sidebar visibility choices available before any usage has been collected", () => {
    render(<HostUsageSettings connectionId="connection" selector={null} />);
    expect(screen.getByRole("button", { name: "Visible in sidebar" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /circle in sidebar/ })).toBeNull();
    expect(screen.getByText("Loading usage…")).toBeTruthy();
  });
  it("writes the current settings owner's custom-profile visibility with an empty cache and read-less grant", () => {
    const server = useRemoteServersStore.getState().servers[0]!;
    useRemoteServersStore.setState({ servers: [{ ...server, scopes: [] }] });
    render(<HostUsageSettings connectionId="connection" selector={null} />);
    fireEvent.click(screen.getByRole("button", { name: "Visible in sidebar" }));
    fireEvent.click(screen.getByRole("option", { name: "Claude Owner" }));
    expect(useSharedSettings.getState().usage.sidebarHiddenProviders).toEqual(["claude:owner"]);
    expect(fetchHostUsage).not.toHaveBeenCalled();
  });

  it("orders host snapshots by providerOrder and toggles collapse all", () => {
    useSharedSettings.setState((state) => ({
      usage: { ...state.usage, providerOrder: ["codex", "claude"] },
    }));
    const store = useHostUsageStore.getState();
    store.complete("connection", store.begin("connection"), [
      {
        providerId: "claude",
        status: "ok",
        windows: [{ id: "session-5h", label: "Session", usedPercent: 10 }],
        fetchedAt: Date.now(),
      },
      {
        providerId: "codex",
        status: "ok",
        windows: [{ id: "weekly", label: "Weekly", usedPercent: 25 }],
        fetchedAt: Date.now(),
      },
    ]);
    const { container } = render(<HostUsageSettings connectionId="connection" selector={null} />);
    const cardIds = [...container.querySelectorAll("[data-usage-provider-id]")].map((el) =>
      el.getAttribute("data-usage-provider-id"),
    );
    expect(cardIds).toEqual(["codex", "claude"]);

    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(useSharedSettings.getState().usage.collapsedProviders).toEqual(["codex", "claude"]);

    fireEvent.click(screen.getByRole("button", { name: "Expand all" }));
    expect(useSharedSettings.getState().usage.collapsedProviders).toEqual([]);
  });

  it("shows valid billed cost-only snapshots in settings and guards estimated cost by display preference", () => {
    const store = useHostUsageStore.getState();
    store.complete("connection", store.begin("connection"), [
      {
        providerId: "billed",
        status: "ok",
        windows: [],
        fetchedAt: Date.now(),
        cost: { amount: 8.76, currency: "USD", period: "cycle", estimated: false },
      },
      {
        providerId: "estimate",
        status: "ok",
        windows: [],
        fetchedAt: Date.now(),
        cost: { amount: 4.32, currency: "USD", period: "30d", estimated: true },
      },
    ]);
    render(<HostUsageSettings connectionId="connection" selector={null} />);
    expect(screen.getByText(/8[.,]76/)).toBeTruthy();
    expect(screen.queryByText(/4[.,]32/)).toBeNull();
    act(() => useSharedSettings.getState().setUsageSetting("showEstimatedCost", true));
    expect(screen.getByText(/4[.,]32/)).toBeTruthy();
    expect(screen.queryByText("No windows reported")).toBeNull();
  });

  it("renders canonical Grok Build profile cards flat without group headings or SDK/ACP labels", () => {
    const store = useHostUsageStore.getState();
    store.complete("connection", store.begin("connection"), [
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
    ]);
    useRemoteServersStore.setState({
      runtime: {
        ...useRemoteServersStore.getState().runtime,
        connection: {
          ...useRemoteServersStore.getState().runtime.connection!,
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

    const { container } = render(<HostUsageSettings connectionId="connection" selector={null} />);

    expect(container.querySelectorAll("h4")).toHaveLength(0);
    const cardIds = [...container.querySelectorAll("[data-usage-provider-id]")].map((el) =>
      el.getAttribute("data-usage-provider-id"),
    );
    expect(cardIds).toEqual(["grok", "grok:work"]);
    expect(screen.getByText("Grok Build")).toBeInTheDocument();
    expect(screen.getByText("Grok Build Work")).toBeInTheDocument();
    expect(screen.getAllByText("Grok Build Team")).toHaveLength(2);
    expect(screen.queryByText(/\b(SDK|CLI|ACP|Windows)\b/)).toBeNull();
  });

  it("shows one signed-in Grok Build card when an older host also reports a signed-out alias", () => {
    const store = useHostUsageStore.getState();
    store.complete("connection", store.begin("connection"), [
      { providerId: "cursor:work", status: "ok", windows: [], fetchedAt: Date.now() },
      {
        providerId: "grok:work@native",
        status: "auth-missing",
        windows: [],
        fetchedAt: Date.now(),
      },
    ]);
    useRemoteServersStore.setState({
      runtime: {
        ...useRemoteServersStore.getState().runtime,
        connection: {
          ...useRemoteServersStore.getState().runtime.connection!,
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

    const { container } = render(<HostUsageSettings connectionId="connection" selector={null} />);

    expect(container.querySelectorAll("h4")).toHaveLength(0);
    expect(screen.getByText("Grok Build Work")).toBeInTheDocument();
    expect(container.querySelectorAll("[data-usage-provider-id]")).toHaveLength(1);
    expect(container.querySelector("[data-usage-provider-id]")).toHaveAttribute(
      "data-usage-provider-id",
      "grok:work",
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh Grok Build Work" }));
    expect(fetchHostUsage).toHaveBeenLastCalledWith("connection", true, {
      providerIds: ["cursor:work"],
      force: true,
    });
    expect(screen.queryByText(/\b(SDK|CLI|ACP)\b/)).toBeNull();
  });
});
