import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";

const bridgeMock = vi.hoisted(() => ({
  isRemoteSession: vi.fn<() => boolean>(() => false),
  isMac: vi.fn<() => boolean>(() => false),
}));

vi.mock("@/renderer/bridge", () => ({
  isMac: bridgeMock.isMac,
  isRemoteSession: bridgeMock.isRemoteSession,
}));

import { AppearanceSettings } from "./AppearanceSettings";

describe("AppearanceSettings", () => {
  beforeEach(() => {
    bridgeMock.isRemoteSession.mockReturnValue(false);
    bridgeMock.isMac.mockReturnValue(false);
    useSharedSettings.setState({ colorfulProjectBadges: false });
  });

  afterEach(() => {
    cleanup();
    useSharedSettings.setState({ colorfulProjectBadges: false });
  });

  it("shows desktop sidebar glass controls in local sessions", () => {
    render(<AppearanceSettings />);

    expect(screen.getByText("Translucent sidebar")).toBeInTheDocument();
    expect(screen.queryByLabelText("Thread docks placement")).not.toBeInTheDocument();
  });

  it("toggles Colorful project badges in both local and remote sessions", () => {
    const { rerender } = render(<AppearanceSettings />);

    const toggle = screen.getByRole("switch", { name: "Colorful project badges" });
    expect(toggle).not.toBeChecked();

    act(() => {
      fireEvent.click(toggle);
    });
    expect(useSharedSettings.getState().colorfulProjectBadges).toBe(true);
    expect(toggle).toBeChecked();

    bridgeMock.isRemoteSession.mockReturnValue(true);
    rerender(<AppearanceSettings />);
    expect(screen.getByRole("switch", { name: "Colorful project badges" })).toBeChecked();
  });

  it("shows translucent sidebar with browser copy while hiding native frosting in remote sessions", () => {
    bridgeMock.isRemoteSession.mockReturnValue(true);
    bridgeMock.isMac.mockReturnValue(true);

    render(<AppearanceSettings />);

    expect(screen.getByText("Translucent sidebar")).toBeInTheDocument();
    expect(screen.getByText("Apply a translucent tint to the sidebar.")).toBeInTheDocument();
    expect(screen.queryByText("Sidebar frosting")).not.toBeInTheDocument();
    expect(screen.getByText("GUI chat font size")).toBeInTheDocument();
  });
});
