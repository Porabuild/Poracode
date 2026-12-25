import { act, useState } from "react";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { pushEscapeHandler } from "@/renderer/components/layout/overlayEscapeStack";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/shared/contracts";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useRemoteServersStore } from "@/renderer/state/remoteServersStore";
import type { RemoteServerRecord } from "@/renderer/state/remoteServers/types";
import { RemoteServersSettings as ControlledSettings } from "./RemoteServersSettings";

// Regression for React #185 on the remote-servers settings page: the row's
// dependents selector allocated a new array per snapshot, so every mounted row
// looped useSyncExternalStore and crashed the renderer as soon as a paired
// record existed. These tests subscribe through the REAL store — a mocked store
// module calls the selector once per render and cannot observe snapshot
// instability — and stub only the connection side-effect bridge so no test
// opens a socket or fetches.
const session = vi.hoisted(() => ({
  connectAll: vi.fn<() => Promise<void>>(async () => {}),
  reconnectServer: vi.fn<(connectionKey: string) => Promise<void>>(async () => {}),
  removeServer:
    vi.fn<(connectionKey: string, options?: { readonly cascadeEnvironments?: boolean }) => void>(),
  getHostUpdateState: vi.fn<(desktopId: string) => unknown>(),
  checkHostUpdate: vi.fn<(desktopId: string) => unknown>(),
  installHostUpdate: vi.fn<() => Promise<void>>(async () => {}),
}));

vi.mock("@/renderer/state/remoteServers/sessionReconnect", () => ({
  createSessionReconnectActions: () => session,
  closeRemoteServerEventSocket: () => {},
  closeAllRemoteServerEventSockets: () => {},
  __resetConnectAllForTest: () => {},
}));

const parentServer: RemoteServerRecord = {
  connectionId: "conn-parent",
  desktopId: "desk-parent",
  label: "Workstation",
  endpoint: "http://127.0.0.1:49153/",
  accessToken: "token-parent",
  scopes: ["projects:manage", "session:read", "session:operate"],
  transport: { kind: "direct" },
};

function environmentDependent(parentConnectionId: string): RemoteServerRecord {
  return {
    connectionId: "conn-environment",
    desktopId: "child-desktop",
    label: "Build box",
    endpoint: "http://127.0.0.1:49154/",
    accessToken: "token-child",
    scopes: ["session:read"],
    transport: {
      kind: "environment",
      environmentId: "11111111-1111-4111-8111-111111111111",
      childDesktopId: "child-desktop",
      parentConnectionId,
    },
  };
}

function runtimeOf(connectionKey: string, status: "online" | "offline") {
  return { [connectionKey]: { status, projects: [], threads: [] } };
}

/** Holds the open connection the way SettingsOverlay does. */
function RemoteServersSettings() {
  const [openServerKey, setOpenServerKey] = useState<string | null>(null);
  return <ControlledSettings openServerKey={openServerKey} onOpenServer={setOpenServerKey} />;
}

function openPage(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
  expect(screen.getByRole("heading", { level: 1, name })).toBeInTheDocument();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
}

describe("RemoteServersSettings", () => {
  beforeEach(() => {
    window.localStorage.clear();
    session.removeServer.mockReset();
    session.reconnectServer.mockReset().mockResolvedValue(undefined);
    useRemoteServersStore.setState({ servers: [], runtime: {}, openThread: null });
  });

  it("shows the saved endpoint without URL credentials and the exact granted permissions", async () => {
    useRemoteServersStore.setState({
      servers: [
        {
          ...parentServer,
          endpoint: "https://user:password@host.example/prefix/?token=secret#credential",
          scopes: ["session:operate"],
        },
      ],
      runtime: runtimeOf("conn-parent", "offline"),
    });
    render(<RemoteServersSettings />);
    openPage("Workstation");
    const page = document.body;
    expect(screen.getByText("https://host.example/prefix/")).toBeInTheDocument();
    expect(page).not.toHaveTextContent("password");
    expect(page).not.toHaveTextContent("secret");
    expect(page).not.toHaveTextContent("token-parent");
    expect(screen.getByText("desk-parent")).toBeInTheDocument();
    fireEvent.click(screen.getByText(/^Granted permissions/));
    expect(screen.getByText("Operate sessions")).toBeVisible();
    expect(screen.queryByText("Manage projects")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add project" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(session.reconnectServer).toHaveBeenCalledWith("conn-parent"));
  });

  it("keeps reconnect disabled during a pending attempt and displays a rejected reconnect", async () => {
    let rejectReconnect!: (error: Error) => void;
    session.reconnectServer.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectReconnect = reject;
        }),
    );
    useRemoteServersStore.setState({
      servers: [parentServer],
      runtime: runtimeOf("conn-parent", "offline"),
    });
    render(<RemoteServersSettings />);
    openPage("Workstation");
    const reconnect = screen.getByRole("button", { name: "Reconnect" });
    fireEvent.click(reconnect);
    expect(reconnect).toBeDisabled();
    await act(async () => rejectReconnect(new Error("Reconnect failed")));
    expect(screen.getByRole("alert")).toHaveTextContent("Reconnect failed");
    expect(reconnect).toBeEnabled();
    await act(async () => {
      useRemoteServersStore.setState({
        runtime: { "conn-parent": { status: "connecting", projects: [], threads: [] } },
      });
    });
    expect(reconnect).toBeDisabled();
  });

  it("shows an environment's child identity without exposing its loopback endpoint", async () => {
    const child = environmentDependent("conn-parent");
    useRemoteServersStore.setState({
      servers: [child],
      runtime: runtimeOf("conn-environment", "offline"),
    });
    render(<RemoteServersSettings />);
    openPage("Build box");
    const page = document.body;
    expect(screen.getByText("child-desktop")).toBeInTheDocument();
    expect(page).not.toHaveTextContent("127.0.0.1:49154");
    expect(screen.queryByText("Saved endpoint")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(session.reconnectServer).toHaveBeenCalledWith("conn-environment"));
  });

  it("shows the offline reason returned by the real reconnect contract", async () => {
    session.reconnectServer.mockImplementation(async () => {
      useRemoteServersStore.setState({
        runtime: {
          "conn-parent": {
            status: "offline",
            message: "Host is unreachable",
            projects: [],
            threads: [],
          },
        },
      });
    });
    useRemoteServersStore.setState({
      servers: [parentServer],
      runtime: runtimeOf("conn-parent", "offline"),
    });
    render(<RemoteServersSettings />);
    openPage("Workstation");
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Host is unreachable");
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeEnabled();
  });

  it.each([
    {
      endpoint: "not-a-url password=secret",
      transport: { kind: "direct" } as const,
      expected: "Unavailable",
    },
    {
      endpoint: "http://127.0.0.1:49153/",
      transport: {
        kind: "ssh",
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          label: "SSH",
          target: "builder@build-box",
          port: 2222,
        },
      } as const,
      expected: "builder@build-box:2222",
    },
    {
      endpoint: "http://127.0.0.1:49153/",
      transport: {
        kind: "ssh",
        connection: {
          id: "11111111-1111-4111-8111-111111111111",
          label: "SSH",
          target: "build-alias",
        },
      } as const,
      expected: "build-alias",
    },
  ])(
    "shows a safe endpoint for $expected and an empty grant",
    async ({ endpoint, transport, expected }) => {
      useRemoteServersStore.setState({
        servers: [{ ...parentServer, endpoint, transport, scopes: [] }],
      });
      render(<RemoteServersSettings />);
      openPage("Workstation");
      const details = screen.getByRole("region", { name: "Connection details" });
      expect(within(details).getByText(expected)).toBeInTheDocument();
      expect(document.body).not.toHaveTextContent("password=secret");
      fireEvent.click(screen.getByText(/^Granted permissions/));
      expect(screen.getByText("No permissions granted.")).toBeVisible();
    },
  );

  it("confirms on the page before removing a connection that owns environments", async () => {
    useRemoteServersStore.setState({
      servers: [parentServer, environmentDependent("conn-parent")],
    });
    render(<RemoteServersSettings />);
    openPage("Workstation");
    fireEvent.click(screen.getByRole("button", { name: "Remove connection" }));
    expect(await screen.findByText("Remove this connection?")).toBeInTheDocument();
    expect(screen.getAllByRole("alertdialog")).toHaveLength(1);
    expect(session.removeServer).not.toHaveBeenCalled();
  });

  it("renders stored paired rows from a real store subscription without an update loop", () => {
    useRemoteServersStore.setState({
      servers: [parentServer],
      runtime: runtimeOf("conn-parent", "online"),
    });

    render(<RemoteServersSettings />);

    // The allocating selector crashed on first mount — before any interaction —
    // so merely painting the stored row is the regression assertion.
    expect(screen.getByRole("button", { name: "Workstation" })).toBeInTheDocument();

    // Any store notification re-runs the row selector; snapshot stability must
    // survive it too, and the offline label must still update.
    act(() => {
      useRemoteServersStore.setState({ runtime: runtimeOf("conn-parent", "offline") });
    });
    expect(screen.getByText("Offline")).toBeInTheDocument();
    // Opening the panel reconnects persisted servers exactly once.
    expect(session.connectAll).toHaveBeenCalledTimes(1);
  });

  it("confirms before removing a paired row that owns environment dependents", async () => {
    useRemoteServersStore.setState({
      servers: [parentServer, environmentDependent("conn-parent")],
      runtime: runtimeOf("conn-parent", "online"),
    });

    render(<RemoteServersSettings />);

    expect(screen.getByRole("button", { name: "Build box" })).toBeInTheDocument();
    // Seed order puts the paired parent's kebab menu first.
    fireEvent.click(screen.getAllByRole("button", { name: "Actions" })[0]!);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));

    expect(await screen.findByText("Remove this connection?")).toBeInTheDocument();
    expect(session.removeServer).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Remove connection and environments" }));
    expect(session.removeServer).toHaveBeenCalledWith("conn-parent", {
      cascadeEnvironments: true,
    });
  });

  it("confirms before removing a paired row without dependents", async () => {
    useRemoteServersStore.setState({
      servers: [parentServer],
      runtime: runtimeOf("conn-parent", "online"),
    });

    render(<RemoteServersSettings />);

    fireEvent.click(screen.getByRole("button", { name: "Actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Removes this device's saved connection and credentials.");
    expect(session.removeServer).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove connection" }));
    expect(session.removeServer).toHaveBeenCalledWith("conn-parent");
  });

  it("returns to the list from the page and after its connection is removed", async () => {
    session.removeServer.mockImplementation(() =>
      useRemoteServersStore.setState({ servers: [], runtime: {} }),
    );
    useRemoteServersStore.setState({
      servers: [parentServer],
      runtime: runtimeOf("conn-parent", "online"),
    });
    render(<RemoteServersSettings />);

    openPage("Workstation");
    fireEvent.click(screen.getByRole("button", { name: "Remote Environments" }));
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Remote Environments");

    openPage("Workstation");
    fireEvent.click(screen.getByRole("button", { name: "Remove connection" }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Remove connection",
      }),
    );
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Remote Environments");
    expect(screen.getByText("No remote environments connected yet.")).toBeInTheDocument();
  });

  it("leaves out sections that would be empty while the host is offline", () => {
    useRemoteServersStore.setState({
      servers: [{ ...parentServer, scopes: [...parentServer.scopes, "ports:forward"] }],
      runtime: runtimeOf("conn-parent", "online"),
    });
    render(<RemoteServersSettings />);
    openPage("Workstation");
    expect(screen.getByRole("heading", { name: "Host-owned environments" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Projects" })).toBeInTheDocument();

    act(() => {
      useRemoteServersStore.setState({ runtime: runtimeOf("conn-parent", "offline") });
    });
    expect(
      screen.queryByRole("heading", { name: "Host-owned environments" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Projects" })).not.toBeInTheDocument();
  });

  it("shows when an offline host was last connected and copies its identifiers", async () => {
    const writeText = vi.fn<(value: string) => Promise<void>>(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    useRemoteServersStore.setState({
      servers: [{ ...parentServer, lastConnectedAt: new Date(2020, 0, 2, 12).getTime() }],
      runtime: runtimeOf("conn-parent", "offline"),
    });
    render(<RemoteServersSettings />);
    openPage("Workstation");
    expect(screen.getByText(/Last connected 1\/2\/20/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy Host ID" }));
    expect(writeText).toHaveBeenCalledWith("desk-parent");
    act(() => {
      useRemoteServersStore.setState({ runtime: runtimeOf("conn-parent", "online") });
    });
    expect(screen.queryByText(/Last connected/)).not.toBeInTheDocument();
  });

  it("returns to the list on Escape, and lets an open field cancel itself first", () => {
    useRemoteServersStore.setState({
      servers: [parentServer],
      runtime: runtimeOf("conn-parent", "online"),
    });
    const closeSettings = vi.fn<() => void>();
    const popOverlay = pushEscapeHandler(closeSettings);
    render(<RemoteServersSettings />);
    openPage("Workstation");

    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Name" }), { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Name" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Workstation");

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Remote Environments");
    expect(closeSettings).not.toHaveBeenCalled();
    popOverlay();
  });

  it("keeps an open form through a brief reconnect", async () => {
    useRemoteServersStore.setState({
      servers: [parentServer],
      runtime: runtimeOf("conn-parent", "online"),
    });
    render(<RemoteServersSettings />);
    openPage("Workstation");
    fireEvent.click(screen.getByRole("button", { name: "Add project" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Clone repo" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Repository URL" }), {
      target: { value: "https://example.com/a.git" },
    });
    act(() => {
      useRemoteServersStore.setState({
        runtime: { "conn-parent": { status: "connecting", projects: [], threads: [] } },
      });
    });
    expect(screen.getByRole("textbox", { name: "Repository URL" })).toHaveValue(
      "https://example.com/a.git",
    );
  });

  it("switches between connections from the breadcrumb", async () => {
    useRemoteServersStore.setState({
      servers: [parentServer, environmentDependent("conn-parent")],
    });
    render(<RemoteServersSettings />);
    openPage("Workstation");

    fireEvent.click(screen.getByRole("button", { name: "Switch connection" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Build box" }));

    expect(await screen.findByRole("heading", { level: 1 })).toHaveTextContent("Build box");
  });

  it("does not repeat host settings that have their own Settings page", () => {
    useRemoteServersStore.setState({
      servers: [parentServer],
      runtime: runtimeOf("conn-parent", "online"),
    });
    render(<RemoteServersSettings />);
    openPage("Workstation");

    expect(screen.queryByText("Title Generation")).not.toBeInTheDocument();
    expect(screen.queryByText("AI Helpers")).not.toBeInTheDocument();
  });

  it("toggles which host projects this device shows", () => {
    useRemoteServersStore.setState({
      servers: [parentServer],
      excludedProjectIds: {},
      runtime: {
        "conn-parent": {
          status: "online",
          projects: [
            {
              id: "project-1",
              name: "Website",
              location: { kind: "posix", path: "/srv/website" },
            } as Project,
          ],
          threads: [],
        },
      },
    });
    render(<RemoteServersSettings />);
    openPage("Workstation");

    const toggle = screen.getByRole("switch", { name: "Show Website in sidebar" });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    expect(useRemoteServersStore.getState().excludedProjectIds).toEqual({
      "conn-parent": ["project-1"],
    });
    expect(screen.getByRole("switch", { name: "Show Website in sidebar" })).not.toBeChecked();
  });
});
