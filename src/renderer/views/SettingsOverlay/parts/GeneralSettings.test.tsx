import { fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";

const bridgeMock = vi.hoisted(() => ({
  isRemoteSession: vi.fn<() => boolean>(() => false),
  isWindows: vi.fn<() => boolean>(() => true),
}));
const adaptiveMock = vi.hoisted(() => ({
  compact: false,
}));
const installMock = vi.hoisted(() => ({
  canInstall: false,
  ios: false,
  promptInstall: vi.fn<() => Promise<boolean>>(async () => true),
}));

vi.mock("@/renderer/adaptiveLayout", () => ({
  useCompactLayout: () => adaptiveMock.compact,
}));
vi.mock("@/renderer/bridge", () => ({
  isRemoteSession: bridgeMock.isRemoteSession,
  isWindows: bridgeMock.isWindows,
  isDevApp: () => false,
}));
vi.mock("@/renderer/pwa/install", () => ({
  useCanInstall: () => installMock.canInstall,
  isIosInstallBrowser: () => installMock.ios,
  promptInstall: installMock.promptInstall,
}));

import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { usePanelStore } from "@/renderer/state/panelStore";
import { GeneralSettings } from "./GeneralSettings";

describe("GeneralSettings", () => {
  beforeEach(() => {
    bridgeMock.isRemoteSession.mockReturnValue(false);
    bridgeMock.isWindows.mockReturnValue(true);
    adaptiveMock.compact = false;
    useSharedSettings.setState({ launchAtStartup: true, startMinimized: true });
    usePanelStore.setState({ rightPanelFollowsThread: true });
    installMock.canInstall = false;
    installMock.ios = false;
    installMock.promptInstall.mockClear();
  });

  it("shows desktop-only editor LSP controls in local sessions", () => {
    render(<GeneralSettings />);

    expect(screen.getByText("Default new thread")).toBeInTheDocument();
    expect(screen.getByText("Sync right panel to active thread")).toBeInTheDocument();
    expect(screen.getByText("Home scope")).toBeInTheDocument();
    expect(screen.getByText("Launch at startup")).toBeInTheDocument();
    expect(screen.getByText("Start minimized")).toBeInTheDocument();
    expect(screen.getByText("Editor LSP")).toBeInTheDocument();
    expect(screen.getByText("Sidebar shortcuts")).toBeInTheDocument();
    expect(screen.getByText("Prevent system sleep")).toBeInTheDocument();
    expect(screen.getByLabelText("Prevent system sleep")).toBeInTheDocument();
    expect(screen.getByLabelText("Prevent screen lock")).toBeInTheDocument();
    expect(screen.queryByText("Pull requests shortcut")).not.toBeInTheDocument();
  });

  it("groups sidebar shortcuts in a reorderable visibility selector", () => {
    useSharedSettings.setState({
      sidebarHiddenShortcuts: ["githubActions"],
      sidebarShortcutOrder: ["pullRequests", "githubActions", "schedules"],
    });
    render(<GeneralSettings />);

    const trigger = screen.getByRole("button", { name: "Sidebar shortcuts" });
    expect(trigger).toHaveTextContent(/^2 \/ /);

    fireEvent.click(trigger);

    const pullRequests = screen.getByRole("option", { name: /Pull requests/ });
    const githubActions = screen.getByRole("option", { name: /GitHub Actions/ });
    const schedules = screen.getByRole("option", { name: /Automations/ });
    expect(pullRequests).toHaveAttribute("aria-selected", "true");
    expect(githubActions).toHaveAttribute("aria-selected", "false");
    expect(schedules).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByRole("button", { name: /Reorder/ }).length).toBeGreaterThan(3);
    expect(screen.getByRole("option", { name: /^Profile/ })).toHaveAttribute(
      "aria-selected",
      "false",
    );

    fireEvent.click(githubActions);
    expect(useSharedSettings.getState().sidebarHiddenShortcuts).toEqual([]);
    expect(trigger).toHaveTextContent(/^3 \/ /);
  });

  it("persists the Windows startup preferences", () => {
    render(<GeneralSettings />);

    const launch = screen.getByRole("switch", { name: "Launch at startup" });
    const minimized = screen.getByRole("switch", { name: "Start minimized" });
    expect(launch).toBeChecked();
    expect(minimized).toBeChecked();

    fireEvent.click(launch);
    fireEvent.click(minimized);

    expect(useSharedSettings.getState().launchAtStartup).toBe(false);
    expect(useSharedSettings.getState().startMinimized).toBe(false);
  });

  it("toggles right panel thread syncing on desktop and hides it in compact layout", () => {
    const { rerender } = render(<GeneralSettings />);
    const toggle = screen.getByRole("switch", { name: "Sync right panel to active thread" });
    expect(toggle).toBeChecked();

    fireEvent.click(toggle);
    expect(usePanelStore.getState().rightPanelFollowsThread).toBe(false);

    adaptiveMock.compact = true;
    rerender(<GeneralSettings />);
    expect(screen.queryByText("Sync right panel to active thread")).not.toBeInTheDocument();
  });

  it("pins and reorders Settings pages by keyboard without enabling other pages", () => {
    useSharedSettings.setState({
      sidebarHiddenShortcuts: ["githubActions"],
      sidebarShortcutOrder: [
        "pullRequests",
        "settings:agents:missing",
        "githubActions",
        "schedules",
      ],
    });
    render(<GeneralSettings />);
    fireEvent.click(screen.getByRole("button", { name: "Sidebar shortcuts" }));
    const profile = screen.getByRole("option", { name: /^Profile/ });
    fireEvent.keyDown(profile, { key: "Enter" });
    expect(profile).toHaveAttribute("aria-selected", "true");
    profile.focus();
    fireEvent.keyDown(profile, { key: "ArrowUp", altKey: true });
    expect(profile).toHaveFocus();
    expect(useSharedSettings.getState().sidebarShortcutOrder.slice(0, 5)).toEqual([
      "pullRequests",
      "settings:agents:missing",
      "githubActions",
      "settings:profile",
      "schedules",
    ]);
    expect(screen.getByRole("option", { name: /^Appearance/ })).toHaveAttribute(
      "aria-selected",
      "false",
    );
    fireEvent.keyDown(profile, { key: " " });
    expect(profile).toHaveAttribute("aria-selected", "false");
  });

  it("selects multiple system sleep conditions and makes Always exclusive", async () => {
    useSharedSettings.setState({ preventSleepWhen: ["working"] });
    render(<GeneralSettings />);

    const trigger = screen.getByLabelText("Prevent system sleep");
    expect(trigger).toHaveTextContent("Working");
    expect(
      screen.getByText(/Keep the system awake while selected conditions are active/),
    ).toBeInTheDocument();

    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("option", { name: "Remote access" }));
    expect(useSharedSettings.getState().preventSleepWhen).toEqual(["working", "remote-access"]);
    expect(trigger).toHaveTextContent("Working, Remote access");

    fireEvent.click(await screen.findByRole("option", { name: "Always" }));
    expect(useSharedSettings.getState().preventSleepWhen).toEqual(["always"]);
    expect(trigger).toHaveTextContent("Always");

    fireEvent.click(await screen.findByRole("option", { name: "Computer Use" }));
    expect(useSharedSettings.getState().preventSleepWhen).toEqual(["computer-use"]);

    fireEvent.click(await screen.findByRole("option", { name: "Computer Use" }));
    expect(useSharedSettings.getState().preventSleepWhen).toEqual([]);
    expect(trigger).toHaveTextContent("Never");
  });

  it("offers screen lock prevention separately and states its limits", async () => {
    useSharedSettings.setState({ preventSleepWhen: ["working"], preventScreenLockWhen: [] });
    render(<GeneralSettings />);

    const trigger = screen.getByLabelText("Prevent screen lock");
    expect(trigger).toHaveTextContent("Never");
    expect(
      screen.getByText(/Keep the display awake while selected conditions are active/),
    ).toBeInTheDocument();

    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("option", { name: "Computer Use" }));

    expect(useSharedSettings.getState().preventScreenLockWhen).toEqual(["computer-use"]);
    expect(useSharedSettings.getState().preventSleepWhen).toEqual(["working"]);
    expect(trigger).toHaveTextContent("Computer Use");
  });

  it("hides Windows startup controls on other desktop platforms", () => {
    bridgeMock.isWindows.mockReturnValue(false);

    render(<GeneralSettings />);

    expect(screen.queryByText("Launch at startup")).not.toBeInTheDocument();
    expect(screen.queryByText("Start minimized")).not.toBeInTheDocument();
  });

  it("shows client General controls while hiding OS-only desktop controls in remote sessions", () => {
    bridgeMock.isRemoteSession.mockReturnValue(true);

    render(<GeneralSettings />);

    expect(screen.getByText("Default new thread")).toBeInTheDocument();
    expect(screen.getByText("Sync right panel to active thread")).toBeInTheDocument();
    expect(screen.getByText("Home scope")).toBeInTheDocument();
    expect(screen.getByText("Sidebar shortcuts")).toBeInTheDocument();
    expect(screen.queryByText("Launch at startup")).not.toBeInTheDocument();
    expect(screen.queryByText("Start minimized")).not.toBeInTheDocument();
    expect(screen.queryByText("Editor LSP")).not.toBeInTheDocument();
    expect(screen.queryByText("Prevent system sleep")).not.toBeInTheDocument();
    expect(screen.queryByText("Prevent screen lock")).not.toBeInTheDocument();
    expect(screen.queryByText("Close to tray")).not.toBeInTheDocument();
  });

  it("hides side-by-side Default new thread in compact layouts while keeping Home scope", () => {
    bridgeMock.isRemoteSession.mockReturnValue(true);
    adaptiveMock.compact = true;

    render(<GeneralSettings />);

    expect(screen.queryByText("Default new thread")).not.toBeInTheDocument();
    expect(screen.getByText("Home scope")).toBeInTheDocument();
    expect(screen.getByText("Sidebar shortcuts")).toBeInTheDocument();
  });

  it("offers the captured browser install prompt in remote sessions", () => {
    bridgeMock.isRemoteSession.mockReturnValue(true);
    installMock.canInstall = true;

    render(<GeneralSettings />);
    fireEvent.click(screen.getByRole("button", { name: "Install" }));

    expect(installMock.promptInstall).toHaveBeenCalledOnce();
  });
});
