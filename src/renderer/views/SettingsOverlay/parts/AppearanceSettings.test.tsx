import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";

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
  });

  it("shows desktop sidebar glass controls in local sessions", () => {
    render(<AppearanceSettings />);

    expect(screen.getByText("Translucent sidebar")).toBeInTheDocument();
    expect(screen.queryByLabelText("Thread docks placement")).not.toBeInTheDocument();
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
