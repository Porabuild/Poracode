import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useExperimentalRuntime } from "@/renderer/state/experimentalRuntime";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import {
  pendingFrontendRestart,
  pendingHelperRestart,
  type ExperimentalRuntime,
  type FrontendFallbackReason,
} from "@/shared/experimentalRuntime";
import { ExperimentalSettings } from "./ExperimentalSettings";
import { MobileSettingsIndex } from "./MobileSettingsIndex";
import { isSettingsSectionVisible } from "./settingsNavigation";

const mock = vi.hoisted(() => ({
  read: vi.fn<() => Promise<unknown>>(),
  restart: vi.fn<() => Promise<void>>(),
  mutate: vi.fn<(request: unknown) => Promise<unknown>>(),
  paired: vi.fn<(key: string, edit: (current: unknown) => unknown) => Promise<void>>(),
  remote: false,
  write: true,
  settings: undefined as Record<string, unknown> | undefined,
}));
vi.mock("@/renderer/bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/renderer/bridge")>()),
  isDevApp: () => false,
  isRemoteSession: () => mock.remote,
  readBridge: () => ({
    getSharedSettings: mock.read,
    relaunchApp: mock.restart,
    settingsTransactionSnapshot: async () => ({ authorityId: "owner", revisions: {} }),
    settingsTransactionMutate: mock.mutate,
  }),
}));
vi.mock("./useScopedHostSettings", () => ({
  useScopedHostSettings: ({
    connectionKey,
    unavailable,
  }: {
    connectionKey?: string;
    unavailable?: boolean;
  }) => ({
    remote: Boolean(connectionKey || unavailable),
    canWrite: mock.write,
    settings: mock.settings,
  }),
}));
vi.mock("@/renderer/state/pairedHostSettings", () => ({ editPairedHostSettings: mock.paired }));

const running: ExperimentalRuntime = {
  activeBackend: "rust",
  requestedBackend: "rust",
  available: true,
  environmentOverride: false,
  frontendAvailable: false,
  helpers: [],
};

describe("Experimental settings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.remote = false;
    mock.settings = undefined;
    mock.write = true;
    mock.mutate.mockResolvedValue({ status: "committed" });
    mock.read.mockResolvedValue({ experimentalRuntime: running });
    useSharedSettings.setState({ bloodHelpersBackend: "rust", bloodFrontend: false });
    useExperimentalRuntime.setState({ local: running, remoteAvailable: false });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    useExperimentalRuntime.setState({ local: undefined, remoteAvailable: false });
  });

  it("uses a revision-checked local edit and only relaunches on the separate action", async () => {
    vi.stubGlobal("innerWidth", 1440);
    render(<ExperimentalSettings />);
    const backend = screen.getByRole("switch", { name: "Blood Backend" });
    expect(backend).not.toBeChecked();
    expect(screen.getByRole("switch", { name: "Blood Frontend" })).toBeDisabled();
    fireEvent.click(backend);
    const button = await screen.findByRole("button", { name: "Restart to apply" });
    expect(mock.mutate).toHaveBeenCalledWith({
      version: 1,
      authorityId: "owner",
      edits: [
        {
          operation: "set",
          expectedRevision: "missing",
          subject: { kind: "field", field: "bloodHelpersBackend" },
          value: "blood",
        },
      ],
    });
    expect(mock.restart).not.toHaveBeenCalled();
    expect(screen.getByText("Active: Rust")).toBeInTheDocument();
    fireEvent.click(button);
    await waitFor(() => expect(mock.restart).toHaveBeenCalledOnce());
  });

  it("keeps the compact index scoped to the paired desktop and never restarts the browser", async () => {
    vi.stubGlobal("innerWidth", 390);
    mock.remote = true;
    mock.settings = { bloodHelpersBackend: "blood", experimentalRuntime: running };
    const open = vi.fn<(key: string) => void>();
    const { unmount } = render(
      <MobileSettingsIndex
        screen="desktop"
        hasDesktop
        showArchived
        onOpenDesktop={() => {}}
        onOpenSchedules={() => {}}
        onOpenSection={open}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Experimental" }));
    expect(open).toHaveBeenCalledWith("experimental");
    unmount();
    render(<ExperimentalSettings connectionKey="paired-b" />);
    expect(screen.getByText("Restart the host to apply this change.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Restart to apply" })).not.toBeInTheDocument();
    const backend = screen.getByRole("switch", { name: "Blood Backend" });
    expect(backend).toBeChecked();
    fireEvent.click(backend);
    await waitFor(() => expect(mock.paired).toHaveBeenCalledOnce());
    const [key, edit] = mock.paired.mock.calls[0]!;
    expect(key).toBe("paired-b");
    expect(edit(mock.settings)).toEqual({ bloodHelpersBackend: "rust" });
    expect(mock.read).not.toHaveBeenCalled();
    expect(mock.mutate).not.toHaveBeenCalled();
    expect(mock.restart).not.toHaveBeenCalled();
  });

  it("keeps opt-out enabled after a failed preflight and avoids a restart loop", () => {
    mock.settings = {
      bloodHelpersBackend: "blood",
      experimentalRuntime: {
        ...running,
        requestedBackend: "blood",
        available: false,
        fallbackReason: "missing",
      },
    };
    render(<ExperimentalSettings connectionKey="failed" />);
    expect(screen.getByText("Fallback to Rust")).toBeInTheDocument();
    expect(screen.getByText("A Blood helper is missing.")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Blood Backend" })).toBeEnabled();
    expect(screen.queryByText("Restart the host to apply this change.")).toBeNull();
  });

  it.each(["old", "viewer", "override", "unavailable"])(
    "does not grant authority to a %s host",
    (mode) => {
      mock.write = mode !== "viewer";
      mock.settings =
        mode === "old"
          ? {}
          : {
              bloodHelpersBackend: "rust",
              experimentalRuntime: {
                ...running,
                environmentOverride: mode === "override",
                available: mode !== "unavailable",
              },
            };
      render(<ExperimentalSettings connectionKey="selected" />);
      expect(screen.getByRole("switch", { name: "Blood Backend" })).toBeDisabled();
      expect(screen.getByRole("switch", { name: "Blood Frontend" })).toBeDisabled();
    },
  );

  it("hides experiments on stable hosts and honors overrides and rollback", () => {
    useExperimentalRuntime.setState({ local: { ...running, available: false } });
    expect(isSettingsSectionVisible("experimental", false)).toBe(false);
    useExperimentalRuntime.setState({ remoteAvailable: true });
    expect(isSettingsSectionVisible("experimental", true)).toBe(true);
    expect(pendingHelperRestart("blood", running)).toBe(true);
    expect(pendingHelperRestart("blood", { ...running, environmentOverride: true })).toBe(false);
    expect(pendingHelperRestart("rust", { ...running, activeBackend: "blood" })).toBe(true);
    expect(pendingHelperRestart("blood", { ...running, fallbackReason: "timeout" })).toBe(false);
    useExperimentalRuntime.setState({
      local: {
        ...running,
        available: false,
        frontendAvailable: false,
        frontendFallbackReason: "crashed",
      },
      remoteAvailable: false,
    });
    expect(isSettingsSectionVisible("experimental", false)).toBe(true);
  });

  it("toggles Blood Frontend locally and relaunches only via Restart to apply", async () => {
    const withFrontend: ExperimentalRuntime = {
      ...running,
      frontendAvailable: true,
      activeFrontend: "electron",
      requestedFrontend: "electron",
    };
    mock.read.mockResolvedValue({ experimentalRuntime: withFrontend });
    useExperimentalRuntime.setState({ local: withFrontend, remoteAvailable: false });
    render(<ExperimentalSettings />);

    expect(screen.getByText("Active: Electron")).toBeInTheDocument();
    const frontend = screen.getByRole("switch", { name: "Blood Frontend" });
    expect(frontend).toBeEnabled();
    expect(frontend).not.toBeChecked();

    fireEvent.click(frontend);
    const button = await screen.findByRole("button", { name: "Restart to apply" });
    expect(mock.mutate).toHaveBeenCalledWith({
      version: 1,
      authorityId: "owner",
      edits: [
        {
          operation: "set",
          expectedRevision: "missing",
          subject: { kind: "field", field: "bloodFrontend" },
          value: true,
        },
      ],
    });
    expect(mock.restart).not.toHaveBeenCalled();

    fireEvent.click(button);
    await waitFor(() => expect(mock.restart).toHaveBeenCalledOnce());
  });

  it("shows Active: Blood and prompts restart when disabling Blood Frontend locally", async () => {
    const activeBlood: ExperimentalRuntime = {
      ...running,
      frontendAvailable: true,
      activeFrontend: "blood",
      requestedFrontend: "blood",
    };
    mock.read.mockResolvedValue({ experimentalRuntime: activeBlood });
    useSharedSettings.setState({ bloodHelpersBackend: "rust", bloodFrontend: true });
    useExperimentalRuntime.setState({ local: activeBlood, remoteAvailable: false });
    render(<ExperimentalSettings />);

    expect(screen.getByText("Active: Blood")).toBeInTheDocument();
    const frontend = screen.getByRole("switch", { name: "Blood Frontend" });
    expect(frontend).toBeEnabled();
    expect(frontend).toBeChecked();
    expect(screen.queryByRole("button", { name: "Restart to apply" })).toBeNull();

    fireEvent.click(frontend);
    expect(await screen.findByRole("button", { name: "Restart to apply" })).toBeInTheDocument();
    expect(mock.mutate).toHaveBeenCalledWith({
      version: 1,
      authorityId: "owner",
      edits: [
        {
          operation: "set",
          expectedRevision: "missing",
          subject: { kind: "field", field: "bloodFrontend" },
          value: false,
        },
      ],
    });
  });

  it.each<[FrontendFallbackReason, string]>([
    ["missing", "The Blood frontend binary is missing."],
    ["invalid", "The Blood frontend failed verification."],
    ["timeout", "The Blood frontend took too long to start."],
    ["unavailable", "The Blood frontend is unavailable on this system."],
    ["handshake", "The Blood frontend failed its startup handshake."],
    ["crashed", "The Blood frontend exited unexpectedly."],
  ])(
    "shows fallback alert for %s, keeps opt-out enabled, and avoids a restart loop",
    async (reason, message) => {
      const fallenBack: ExperimentalRuntime = {
        ...running,
        frontendAvailable: false,
        activeFrontend: "electron",
        requestedFrontend: "blood",
        frontendFallbackReason: reason,
      };
      mock.read.mockResolvedValue({ experimentalRuntime: fallenBack });
      useSharedSettings.setState({ bloodHelpersBackend: "rust", bloodFrontend: true });
      useExperimentalRuntime.setState({ local: fallenBack, remoteAvailable: false });
      render(<ExperimentalSettings />);

      expect(screen.getByText("Fallback to Electron")).toBeInTheDocument();
      expect(screen.getByText(message)).toBeInTheDocument();
      const frontend = screen.getByRole("switch", { name: "Blood Frontend" });
      expect(frontend).toBeEnabled();
      expect(frontend).toBeChecked();
      expect(pendingFrontendRestart(true, fallenBack)).toBe(false);
      expect(screen.queryByRole("button", { name: "Restart to apply" })).toBeNull();

      fireEvent.click(frontend);
      await waitFor(() =>
        expect(mock.mutate).toHaveBeenCalledWith({
          version: 1,
          authorityId: "owner",
          edits: [
            {
              operation: "set",
              expectedRevision: "missing",
              subject: { kind: "field", field: "bloodFrontend" },
              value: false,
            },
          ],
        }),
      );
      await waitFor(() => expect(frontend).not.toBeChecked());
      expect(screen.queryByRole("button", { name: "Restart to apply" })).toBeNull();
    },
  );

  it("disables Blood Frontend and shows info alert when frontendEnvironmentOverride is set", () => {
    const overridden: ExperimentalRuntime = {
      ...running,
      frontendAvailable: true,
      activeFrontend: "blood",
      requestedFrontend: "electron",
      frontendEnvironmentOverride: true,
    };
    mock.read.mockResolvedValue({ experimentalRuntime: overridden });
    useSharedSettings.setState({ bloodHelpersBackend: "rust", bloodFrontend: false });
    useExperimentalRuntime.setState({ local: overridden, remoteAvailable: false });
    render(<ExperimentalSettings />);

    expect(screen.getByText("An environment variable selects the frontend.")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Blood Frontend" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Restart to apply" })).toBeNull();
  });

  it("keeps Blood Frontend disabled on paired remote hosts and remote web sessions without mutating them", () => {
    const withFrontend: ExperimentalRuntime = {
      ...running,
      frontendAvailable: true,
      activeFrontend: "electron",
      requestedFrontend: "electron",
      frontendFallbackReason: "crashed",
      frontendEnvironmentOverride: true,
    };
    mock.settings = {
      bloodHelpersBackend: "rust",
      bloodFrontend: true,
      experimentalRuntime: withFrontend,
    };

    const { unmount } = render(<ExperimentalSettings connectionKey="paired-host" />);
    expect(screen.getByText("Desktop app only")).toBeInTheDocument();
    const pairedSwitch = screen.getByRole("switch", { name: "Blood Frontend" });
    expect(pairedSwitch).toBeDisabled();
    expect(screen.queryByText("Restart the host to apply this change.")).toBeNull();
    expect(screen.queryByText("The Blood frontend exited unexpectedly.")).toBeNull();
    expect(screen.queryByText("An environment variable selects the frontend.")).toBeNull();
    fireEvent.click(pairedSwitch);
    expect(mock.paired).not.toHaveBeenCalled();
    expect(mock.mutate).not.toHaveBeenCalled();
    unmount();

    mock.remote = true;
    render(<ExperimentalSettings />);
    expect(screen.getByText("Desktop app only")).toBeInTheDocument();
    const webSwitch = screen.getByRole("switch", { name: "Blood Frontend" });
    expect(webSwitch).toBeDisabled();
    fireEvent.click(webSwitch);
    expect(mock.paired).not.toHaveBeenCalled();
    expect(mock.mutate).not.toHaveBeenCalled();
  });
});
