import type { ReactNode } from "react";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useProviderUsageStore } from "@/renderer/state/providerUsageStore";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import type { RemoteServerRecord } from "@/renderer/state/remoteServers/types";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { useUsageScopeStore } from "@/renderer/state/usageScopeStore";
import { UsageSettings } from "./UsageSettings";

const session = vi.hoisted(() => ({ remote: false, compact: true }));
const getProviderUsage = vi.hoisted(() =>
  vi.fn<() => Promise<{ snapshots: []; fromCache: boolean }>>(),
);
vi.mock("@/renderer/bridge", () => ({
  isRemoteSession: () => session.remote,
  readBridge: () => ({ getProviderUsage }),
}));
vi.mock("@/renderer/state/remoteServersStore", async () => {
  const { create } = await import("zustand");
  return {
    useRemoteServersStore: create(() => ({ servers: [] })),
  };
});
vi.mock("@/renderer/adaptiveLayout", () => ({ useCompactLayout: () => session.compact }));
vi.mock("./HostUsageSettings", () => ({
  HostUsageSettings: (props: { connectionId: string; selector: ReactNode }) => (
    <div>
      {props.selector}
      <span data-testid="host-view">{props.connectionId}</span>
    </div>
  ),
}));
vi.mock("./UsageDisplaySettings", () => ({
  UsageDisplaySettings: () => <div>Usage display settings</div>,
}));
vi.mock("@/renderer/components/providers/settings/UsageProviderRow", () => ({
  UsageProviderRow: (props: { id: string; label: string }) => (
    <div data-testid={`usage-row-${props.id}`}>{props.label}</div>
  ),
}));
vi.mock("./SettingsForm", () => ({
  SettingsPage: (props: { children: ReactNode }) => <div>{props.children}</div>,
  SettingsGroup: (props: { children: ReactNode }) => <div>{props.children}</div>,
  SettingsSection: (props: {
    title?: ReactNode;
    description?: ReactNode;
    children?: ReactNode;
  }) => (
    <section>
      <h2>{props.title}</h2>
      {props.description ? <p>{props.description}</p> : null}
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
  SettingRow: (props: { title?: ReactNode; children?: ReactNode }) => (
    <div>
      {props.title}
      {props.children}
    </div>
  ),
}));
vi.mock("@/renderer/components/common", () => ({
  Button: () => <span />,
  ToggleSwitch: () => <span />,
  Select: (props: {
    options: { id: string; label: string }[];
    value: string;
    onChange: (value: string) => void;
  }) => (
    <select
      aria-label="Usage host"
      value={props.value}
      onChange={(event) => props.onChange(event.target.value)}
    >
      {props.options.map((option) => (
        <option key={option.id} value={option.id}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

function host(connectionId: string): RemoteServerRecord {
  return {
    connectionId,
    desktopId: "same-host",
    label: connectionId,
    endpoint: "https://host.test",
    accessToken: "fixture",
    scopes: ["session:read"],
  };
}

describe("usage host selection", () => {
  beforeEach(() => {
    session.remote = false;
    session.compact = true;
    useUsageScopeStore.setState({ desktopId: null });
    useProviderUsageStore.setState({ snapshots: {} });
    getProviderUsage.mockClear();
    getProviderUsage.mockResolvedValue({ snapshots: [], fromCache: true });
    useRemoteServersStore.setState({
      servers: [
        host("parent"),
        {
          ...host("environment"),
          transport: {
            kind: "environment",
            environmentId: "child",
            parentConnectionId: "parent",
            childDesktopId: "same-host",
          },
        },
      ],
    });
  });
  afterEach(cleanup);

  it("selects environment connection identity rather than an aliased desktop ID, then returns to current host", () => {
    render(<UsageSettings />);
    expect(screen.queryByTestId("host-view")).toBeNull();
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: JSON.stringify(["connection", "environment"]) },
    });
    expect(screen.getByTestId("host-view").textContent).toBe("environment");
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "current" } });
    expect(screen.queryByTestId("host-view")).toBeNull();
  });

  it("keeps the current-host option reachable after the last selected connection is removed", async () => {
    useRemoteServersStore.setState({ servers: [host("parent")] });
    render(<UsageSettings />);
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: JSON.stringify(["connection", "parent"]) },
    });
    await act(() => useRemoteServersStore.setState({ servers: [] }));
    expect(screen.getByTestId("host-view").textContent).toBe("parent");
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "current" } });
    expect(screen.queryByTestId("host-view")).toBeNull();
  });

  it("follows the scope the Usage panel shares and leaves the wide layout to the host bar", () => {
    session.compact = false;
    useUsageScopeStore.setState({ desktopId: "parent" });
    render(<UsageSettings />);
    expect(screen.getByTestId("host-view").textContent).toBe("parent");
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("keeps a connection named current distinct from the local sentinel", () => {
    useRemoteServersStore.setState({ servers: [host("current")] });
    render(<UsageSettings />);
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: JSON.stringify(["connection", "current"]) },
    });
    expect(screen.getByTestId("host-view").textContent).toBe("current");
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "current" } });
    expect(screen.queryByTestId("host-view")).toBeNull();
  });

  it("gives a remote client the current-host page for its bridge host, not a host view", async () => {
    // The bridge host collects the usage and owns the tracking policy, so a
    // remote client reads it through the bridge like the desktop's own host.
    session.remote = true;
    session.compact = false;
    useUsageScopeStore.setState({ desktopId: "parent" });
    render(<UsageSettings />);
    expect(screen.queryByTestId("host-view")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByText("Usage display settings")).toBeInTheDocument();
    expect(screen.getByText("Tracked providers")).toBeInTheDocument();
    expect(screen.getByText("Default auto-refresh (minutes)")).toBeInTheDocument();
    expect(screen.queryByText("Quotas")).toBeNull();
    expect(getProviderUsage).toHaveBeenCalledTimes(1);
  });

  it("gives a remote client the current-host page in the compact layout too", () => {
    session.remote = true;
    render(<UsageSettings />);
    // Hosts are switched through the overlay's host bar, not an inline picker.
    expect(screen.queryByTestId("host-view")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByText("Tracked providers")).toBeInTheDocument();
  });

  it("renders exactly one flat row per Grok Build profile without SDK or Windows duplicates", () => {
    session.remote = false;
    session.compact = false;
    useSharedSettings.setState((state) => ({
      agentInstances: {
        work: {
          id: "work",
          driver: "grok",
          displayName: "work",
          environment: { CURSOR_API_KEY: { value: "lc-redacted", sensitive: true } },
        },
      },
      usage: { ...state.usage, disabledProviders: [] },
    }));
    useProviderUsageStore.setState({
      snapshots: {
        grok: {
          providerId: "grok",
          status: "ok",
          plan: "Grok Build Team",
          windows: [],
          fetchedAt: 1,
        },
        "grok:work": {
          providerId: "grok:work",
          status: "ok",
          plan: "Grok Build Team",
          windows: [],
          fetchedAt: 1,
        },
      },
    });

    const { container } = render(<UsageSettings />);

    expect(container.querySelectorAll("h4")).toHaveLength(0);
    const rows = [...container.querySelectorAll('[data-testid^="usage-row-"]')].filter((el) =>
      el.getAttribute("data-testid")?.match(/^usage-row-(?:grok|cursor)/),
    );
    expect(rows.map((row) => [row.getAttribute("data-testid"), row.textContent])).toEqual([
      ["usage-row-grok", "Grok Build"],
      ["usage-row-grok:work", "Grok Build work"],
    ]);
    expect(screen.queryByText(/\b(SDK|CLI \/ ACP|Windows)\b/)).toBeNull();
  });
});
