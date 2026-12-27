import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/renderer/testUtils/i18n";
import { useExperimentalRuntime } from "@/renderer/state/experimentalRuntime";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { pendingHelperRestart, type ExperimentalRuntime } from "@/shared/experimentalRuntime";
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
  });
});
