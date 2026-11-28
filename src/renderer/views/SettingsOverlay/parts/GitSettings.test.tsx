import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";

const bridgeMock = vi.hoisted(() => ({
  isRemoteSession: vi.fn<() => boolean>(() => false),
}));
const adaptiveMock = vi.hoisted(() => ({
  compact: false,
}));

vi.mock("@/renderer/adaptiveLayout", () => ({
  useCompactLayout: () => adaptiveMock.compact,
}));

vi.mock("@/renderer/bridge", () => ({
  isRemoteSession: bridgeMock.isRemoteSession,
}));

import { GitSettings } from "./GitSettings";

describe("GitSettings", () => {
  beforeEach(() => {
    bridgeMock.isRemoteSession.mockReturnValue(false);
    adaptiveMock.compact = false;
  });

  it("shows client and host git settings split by scope in local sessions", () => {
    render(<GitSettings hostLabel="Local" />);

    expect(screen.getByText("This device")).toBeInTheDocument();
    expect(screen.getByText("Host")).toBeInTheDocument();
    expect(screen.getByText("Local")).toBeInTheDocument();
    expect(screen.getByText("Git review mode")).toBeInTheDocument();
    expect(screen.getByText("Default Create PR action")).toBeInTheDocument();
    expect(screen.getByText("Default PR automation")).toBeInTheDocument();
    expect(screen.getByText("Merge method")).toBeInTheDocument();
    expect(screen.getByRole("slider", { name: "Default PR automation" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Merge method/ })).toBeInTheDocument();
    expect(screen.getByText("Auto Fix")).toBeInTheDocument();
    expect(screen.getByText("Auto Merge")).toBeInTheDocument();
  });

  it("keeps Git review mode available on wide remote sessions and hides it on compact layouts", () => {
    bridgeMock.isRemoteSession.mockReturnValue(true);

    const { rerender } = render(<GitSettings />);
    expect(screen.getByText("Git review mode")).toBeInTheDocument();
    expect(screen.getByText("Default Create PR action")).toBeInTheDocument();

    adaptiveMock.compact = true;
    rerender(<GitSettings />);
    expect(screen.queryByText("Git review mode")).not.toBeInTheDocument();
    expect(screen.getByText("Default Create PR action")).toBeInTheDocument();
  });

  it("keeps This device controls editable when the selected remote host is unavailable", () => {
    bridgeMock.isRemoteSession.mockReturnValue(true);

    render(<GitSettings unavailable hostLabel="Mac Studio" />);

    expect(screen.getByText("Git review mode")).toBeInTheDocument();
    expect(screen.getByText("Default Create PR action")).toBeInTheDocument();
    expect(screen.getByText("Mac Studio")).toBeInTheDocument();
    expect(screen.getByText("Settings unavailable")).toBeInTheDocument();
    expect(screen.queryByText("Default PR automation")).not.toBeInTheDocument();
    expect(screen.queryByText("Merge method")).not.toBeInTheDocument();
  });
});
