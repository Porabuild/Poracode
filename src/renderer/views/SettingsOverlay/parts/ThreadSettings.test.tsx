import { fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import {
  setConfirmThreadDelete,
  shouldConfirmThreadDelete,
} from "@/renderer/state/threadDeletePreference";
import {
  setOpenChatPullRequests,
  shouldOpenChatPullRequests,
} from "@/renderer/state/chatPullRequestPreference";

const bridgeMock = vi.hoisted(() => ({
  isMac: vi.fn<() => boolean>(() => false),
  isRemoteSession: vi.fn<() => boolean>(() => false),
}));

const scopedHostMock = vi.hoisted(() => ({
  settings: null as Record<string, unknown> | null,
  update: vi.fn<(patch: unknown) => void>(),
}));

vi.mock("@/renderer/bridge", () => ({
  isMac: bridgeMock.isMac,
  isRemoteSession: bridgeMock.isRemoteSession,
}));

vi.mock("./useScopedHostSettings", () => ({
  useScopedHostSettings: (target: { connectionKey?: string; unavailable?: boolean }) => ({
    remote: Boolean(target.connectionKey || target.unavailable),
    settings: target.unavailable ? null : scopedHostMock.settings,
    update: scopedHostMock.update,
  }),
}));

import { ThreadSettings } from "./ThreadSettings";

describe("ThreadSettings", () => {
  beforeEach(() => {
    bridgeMock.isMac.mockReturnValue(false);
    bridgeMock.isRemoteSession.mockReturnValue(false);
    scopedHostMock.settings = null;
    scopedHostMock.update.mockReset();
    localStorage.clear();
    useSharedSettings.setState({ followUpBehavior: "steer" });
  });

  it("shows client and host thread controls split by scope in local sessions", () => {
    render(<ThreadSettings hostLabel="Local" />);

    expect(screen.getByText("This device")).toBeInTheDocument();
    expect(screen.getByText("Host")).toBeInTheDocument();
    expect(screen.getByText("Local")).toBeInTheDocument();
    expect(screen.getByText("Follow-up behavior")).toBeInTheDocument();
    expect(screen.getByText("Default thread removal")).toBeInTheDocument();
    expect(screen.getByText("Confirm before deleting threads")).toBeInTheDocument();
    expect(screen.getByText("Unload idle threads after")).toBeInTheDocument();
    expect(screen.getByText("Auto-archive done threads after")).toBeInTheDocument();
    expect(screen.getByText("Mark done when the pull request merges")).toBeInTheDocument();
    expect(screen.getByText("Max active agent sessions")).toBeInTheDocument();
    expect(screen.getByText("Max active terminal shells")).toBeInTheDocument();
    expect(screen.getByText("Max active generation helpers")).toBeInTheDocument();
    expect(screen.getByText(/Ctrl\+Enter uses the opposite action/u)).toBeInTheDocument();
  });

  it("shows client and host controls on a connected remote host", () => {
    bridgeMock.isRemoteSession.mockReturnValue(true);
    scopedHostMock.settings = {
      staleThreadUnloadMinutes: 45,
      autoArchiveDoneAfterDays: 7,
      autoMarkDoneOnPrMerge: true,
      hostResourceAdmission: {
        maxActiveAgentSessions: 4,
        maxActiveTerminalShells: 2,
        maxActiveGenerationHelpers: 1,
      },
    };

    render(<ThreadSettings connectionKey="mac-1" hostLabel="Mac Studio" />);

    expect(screen.getByText("Follow-up behavior")).toBeInTheDocument();
    expect(screen.getByText("Default thread removal")).toBeInTheDocument();
    expect(screen.getByText("Confirm before deleting threads")).toBeInTheDocument();
    expect(screen.getByText("Mac Studio")).toBeInTheDocument();
    expect(screen.getByText("Unload idle threads after")).toBeInTheDocument();
    expect(screen.getByText("Auto-archive done threads after")).toBeInTheDocument();
    expect(screen.getByText("Mark done when the pull request merges")).toBeInTheDocument();
    expect(screen.getByText("Max active agent sessions")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("switch", { name: "Mark done when the pull request merges" }));
    expect(scopedHostMock.update).toHaveBeenCalledWith({ autoMarkDoneOnPrMerge: false });
  });

  it("hides omitted additive host settings on an older remote host while keeping client controls", () => {
    bridgeMock.isRemoteSession.mockReturnValue(true);
    scopedHostMock.settings = {
      autoArchiveDoneAfterDays: 5,
    };

    render(<ThreadSettings connectionKey="legacy-host" hostLabel="Legacy" />);

    expect(screen.getByText("Follow-up behavior")).toBeInTheDocument();
    expect(screen.getByText("Default thread removal")).toBeInTheDocument();
    expect(screen.getByText("Confirm before deleting threads")).toBeInTheDocument();
    expect(screen.getByText("Auto-archive done threads after")).toBeInTheDocument();
    expect(screen.queryByText("Unload idle threads after")).not.toBeInTheDocument();
    expect(screen.queryByText("Mark done when the pull request merges")).not.toBeInTheDocument();
    expect(screen.queryByText("Max active agent sessions")).not.toBeInTheDocument();
  });

  it("shows Settings unavailable when a remote host omits all host thread settings", () => {
    bridgeMock.isRemoteSession.mockReturnValue(true);
    scopedHostMock.settings = {};

    render(<ThreadSettings connectionKey="legacy-host" hostLabel="Legacy" />);

    expect(screen.getByText("Follow-up behavior")).toBeInTheDocument();
    expect(screen.getByText("Legacy")).toBeInTheDocument();
    expect(screen.getByText("Settings unavailable")).toBeInTheDocument();
  });

  it("keeps This device interactive when the selected remote host is unavailable", () => {
    bridgeMock.isRemoteSession.mockReturnValue(true);

    render(<ThreadSettings unavailable hostLabel="Offline Host" />);

    expect(screen.getByText("Follow-up behavior")).toBeInTheDocument();
    expect(screen.getByText("Default thread removal")).toBeInTheDocument();
    expect(screen.getByText("Confirm before deleting threads")).toBeInTheDocument();
    expect(screen.getByText("Offline Host")).toBeInTheDocument();
    expect(screen.getByText("Settings unavailable")).toBeInTheDocument();
    expect(screen.queryByText("Unload idle threads after")).not.toBeInTheDocument();
  });

  it("lets users choose the queued follow-up action", async () => {
    render(<ThreadSettings />);

    fireEvent.click(screen.getByLabelText("Follow-up behavior"));
    fireEvent.click(await screen.findByRole("option", { name: "Queue" }));

    expect(useSharedSettings.getState().followUpBehavior).toBe("queue");
  });

  it("uses the Mac shortcut label on macOS", () => {
    bridgeMock.isMac.mockReturnValue(true);

    render(<ThreadSettings />);

    expect(screen.getByText(/Cmd\+Enter uses the opposite action/u)).toBeInTheDocument();
  });

  it("lets users restore the delete confirmation", () => {
    setConfirmThreadDelete(false);
    render(<ThreadSettings />);

    const confirmation = screen.getByRole("switch", {
      name: "Confirm before deleting threads",
    });
    expect(confirmation).not.toBeChecked();

    fireEvent.click(confirmation);

    expect(confirmation).toBeChecked();
    expect(shouldConfirmThreadDelete()).toBe(true);
  });

  it("defaults to opening chat pull requests when no preference is stored", () => {
    expect(localStorage.length).toBe(0);
    expect(shouldOpenChatPullRequests()).toBe(true);
  });

  it("persists the open-chat-pull-requests toggle from This device", () => {
    render(<ThreadSettings />);

    const toggle = screen.getByRole("switch", {
      name: "Open GitHub pull requests in Poracode",
    });
    expect(toggle).toBeChecked();

    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(shouldOpenChatPullRequests()).toBe(false);

    fireEvent.click(toggle);
    expect(toggle).toBeChecked();
    expect(shouldOpenChatPullRequests()).toBe(true);
  });

  it("restores a stored open-chat-pull-requests preference", () => {
    setOpenChatPullRequests(false);
    render(<ThreadSettings />);

    expect(
      screen.getByRole("switch", { name: "Open GitHub pull requests in Poracode" }),
    ).not.toBeChecked();
  });

  it("keeps the confirmation switch on when the opt-out cannot be stored", () => {
    setConfirmThreadDelete(true);
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    });
    try {
      render(<ThreadSettings />);
      const confirmation = screen.getByRole("switch", {
        name: "Confirm before deleting threads",
      });
      expect(confirmation).toBeChecked();
      fireEvent.click(confirmation);
      expect(confirmation).toBeChecked();
      expect(shouldConfirmThreadDelete()).toBe(true);
    } finally {
      setItem.mockRestore();
    }
  });
});
