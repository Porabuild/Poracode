import { describe, expect, it, vi } from "vitest";
import type { FrontendFallbackReason } from "@/shared/experimentalRuntime";
import type { ManagedLoopbackBootstrap } from "@/shared/managedLoopback";
import type {
  BloodFrontendFallbackEvent,
  LaunchBloodFrontendOptions,
  LaunchBloodFrontendResult,
} from "./backend/desktopBloodFrontend";

vi.mock("./diagnostics/sentry", () => ({ captureMainException: vi.fn<() => void>() }));

vi.mock("electron", () => ({
  app: {
    isPackaged: false,
    getPath: () => "/tmp",
    getVersion: () => "2.0.0",
    quit: vi.fn<() => void>(),
  },
  globalShortcut: {},
  Menu: { setApplicationMenu: vi.fn<() => void>() },
  powerSaveBlocker: {
    start: vi.fn<() => number>(() => 1),
    stop: vi.fn<() => void>(),
    isStarted: vi.fn<() => boolean>(() => false),
  },
  safeStorage: { isEncryptionAvailable: vi.fn<() => boolean>(() => false) },
  session: { fromPartition: vi.fn<() => void>() },
  ipcMain: { handle: vi.fn<() => void>(), on: vi.fn<() => void>() },
  BrowserWindow: vi.fn<() => void>(),
  Tray: vi.fn<() => void>(),
  nativeImage: { createFromPath: vi.fn<() => void>() },
}));

const { launchManagedBloodFrontend, prepareDesktopUpdate } = await import("./desktopAppReady");

type BootstrapCallFn = (
  procedure: "getManagedLoopbackBootstrap",
  payload: Record<string, never>,
) => Promise<ManagedLoopbackBootstrap | null>;

type LaunchFn = (options: LaunchBloodFrontendOptions) => Promise<LaunchBloodFrontendResult>;
type RecordFallbackFn = (reason: FrontendFallbackReason, detail: string) => boolean;

function createLease() {
  return {
    generation: "gen-ready-1",
    paths: { profileNamespace: "profile-ns-ready" },
    assertActive: vi.fn<() => void>(),
  };
}

describe("launchManagedBloodFrontend", () => {
  it("fetches managed loopback bootstrap and passes pairingUrl to bloodFrontend.launch", async () => {
    const launch = vi.fn<LaunchFn>(async () => ({ launched: true }));
    const recordFallback = vi.fn<RecordFallbackFn>();
    const openElectronStartupWindow = vi.fn<() => void>();
    const showAndFocusElectronWindow = vi.fn<() => void>();
    const onCleanExit = vi.fn<() => void>();
    const callService = vi.fn<BootstrapCallFn>(async () => ({
      endpoint: "http://127.0.0.1:41234/",
      pairingUrl: "http://127.0.0.1:41234/#token=loopback-secret",
    }));

    const updater = {
      initialize: vi.fn<() => void>(),
      getStatus: vi.fn<import("./updates/autoUpdater").AutoUpdaterController["getStatus"]>(
        () => null,
      ),
      checkForUpdate: vi.fn<() => Promise<void>>(async () => {}),
      startUpdateDownload: vi.fn<() => Promise<void>>(async () => {}),
      installUpdate: vi.fn<() => void>(),
    };
    await launchManagedBloodFrontend({
      autoUpdater: updater,
      bloodFrontend: { launch, recordFallback },
      backendHost: { callService },
      ownerLease: createLease(),
      rootDir: "/tmp/poracode-root",
      channel: "nightly",
      showOnReady: true,
      isQuitting: () => false,
      openElectronStartupWindow,
      showAndFocusElectronWindow,
      onCleanExit,
    });

    expect(callService).toHaveBeenCalledExactlyOnceWith("getManagedLoopbackBootstrap", {});
    expect(recordFallback).not.toHaveBeenCalled();
    expect(openElectronStartupWindow).not.toHaveBeenCalled();
    expect(launch).toHaveBeenCalledOnce();
    expect(launch.mock.calls[0]![0]).toMatchObject({
      rootDir: "/tmp/poracode-root",
      channel: "nightly",
      pairingUrl: "http://127.0.0.1:41234/#token=loopback-secret",
      showOnReady: true,
    });

    const options = launch.mock.calls[0]![0];
    expect(options.appVersion).toBe("2.0.0");
    options.onUpdateAction!("check");
    options.onUpdateAction!("install");
    expect(updater.installUpdate).not.toHaveBeenCalled();
    updater.getStatus.mockReturnValue({ type: "update-available", version: "2.1.0" });
    options.onUpdateAction!("download");
    updater.getStatus.mockReturnValue({ type: "downloaded", version: "2.1.0" });
    options.onUpdateAction!("install");
    expect(updater.checkForUpdate).toHaveBeenCalledOnce();
    expect(updater.startUpdateDownload).toHaveBeenCalledOnce();
    expect(updater.installUpdate).toHaveBeenCalledOnce();

    const { desktopApp } = await import("./desktopAppState");
    const previous = desktopApp.bloodFrontend;
    const sendUpdateStatus = vi.fn<(status: unknown) => void>();
    try {
      desktopApp.bloodFrontend = { sendUpdateStatus } as unknown as typeof previous;
      const { captureMainException } = await import("./diagnostics/sentry");
      updater.getStatus.mockReturnValue({ type: "update-available", version: "2.1.0" });
      const classified = { type: "error", messageKey: "update.serviceUnavailable" };
      updater.startUpdateDownload.mockImplementationOnce(async () => {
        sendUpdateStatus(classified);
        throw new Error("private download failure");
      });
      options.onUpdateAction!("download");
      await Promise.resolve();
      expect(sendUpdateStatus).toHaveBeenCalledExactlyOnceWith(classified);
      expect(captureMainException).not.toHaveBeenCalled();

      updater.checkForUpdate.mockRejectedValueOnce(new Error("load failed"));
      options.onUpdateAction!("check");
      await vi.waitFor(() =>
        expect(sendUpdateStatus).toHaveBeenCalledWith({
          type: "error",
          messageKey: "update.operationFailed",
        }),
      );
    } finally {
      desktopApp.bloodFrontend = previous;
    }

    // Verify wired fallback routes pre-ready vs post-ready to the right Electron window action.
    const onFallback = launch.mock.calls[0]![0].onFallback!;
    onFallback({
      reason: "timeout",
      detail: "timed out",
      afterReady: false,
    } as BloodFrontendFallbackEvent);
    expect(openElectronStartupWindow).toHaveBeenCalledOnce();
    expect(showAndFocusElectronWindow).not.toHaveBeenCalled();

    onFallback({
      reason: "crashed",
      detail: "crashed",
      afterReady: true,
    } as BloodFrontendFallbackEvent);
    expect(showAndFocusElectronWindow).toHaveBeenCalledOnce();
  });

  it("falls back cleanly to Electron and latches fallback when getManagedLoopbackBootstrap rejects", async () => {
    const launch = vi.fn<LaunchFn>();
    const recordFallback = vi.fn<RecordFallbackFn>();
    const openElectronStartupWindow = vi.fn<() => void>();
    const callService = vi.fn<BootstrapCallFn>(async () => {
      throw new Error("loopback server disabled #token=private-marker");
    });

    await launchManagedBloodFrontend({
      bloodFrontend: { launch, recordFallback },
      backendHost: { callService },
      ownerLease: createLease(),
      rootDir: "/tmp/poracode-root",
      channel: "nightly",
      showOnReady: true,
      isQuitting: () => false,
      openElectronStartupWindow,
      showAndFocusElectronWindow: vi.fn<() => void>(),
      onCleanExit: vi.fn<() => void>(),
    });

    expect(launch).not.toHaveBeenCalled();
    expect(recordFallback).toHaveBeenCalledOnce();
    expect(recordFallback.mock.calls[0]![0]).toBe("handshake");
    expect(recordFallback.mock.calls[0]![1]).toBe("Managed loopback bootstrap failed.");
    expect(openElectronStartupWindow).toHaveBeenCalledOnce();
  });

  it.each([
    ["null bootstrap", null],
    ["empty pairingUrl", { endpoint: "http://127.0.0.1:41234/", pairingUrl: "" }],
    ["whitespace pairingUrl", { endpoint: "http://127.0.0.1:41234/", pairingUrl: "   " }],
  ])(
    "falls back cleanly to Electron and latches fallback when bootstrap returns %s",
    async (_label, response) => {
      const launch = vi.fn<LaunchFn>();
      const recordFallback = vi.fn<RecordFallbackFn>();
      const openElectronStartupWindow = vi.fn<() => void>();
      const callService = vi.fn<BootstrapCallFn>(
        async () => response as ManagedLoopbackBootstrap | null,
      );

      await launchManagedBloodFrontend({
        bloodFrontend: { launch, recordFallback },
        backendHost: { callService },
        ownerLease: createLease(),
        rootDir: "/tmp/poracode-root",
        channel: "nightly",
        showOnReady: true,
        isQuitting: () => false,
        openElectronStartupWindow,
        showAndFocusElectronWindow: vi.fn<() => void>(),
        onCleanExit: vi.fn<() => void>(),
      });

      expect(launch).not.toHaveBeenCalled();
      expect(recordFallback).toHaveBeenCalledOnce();
      expect(recordFallback.mock.calls[0]![0]).toBe("handshake");
      expect(openElectronStartupWindow).toHaveBeenCalledOnce();
    },
  );

  it("honors Show queued during a failed hidden bootstrap", async () => {
    const show = vi.fn<() => void>();
    const open = vi.fn<() => void>();
    const launch = vi.fn<LaunchFn>();
    const recordFallback = vi.fn<RecordFallbackFn>(() => true);
    await launchManagedBloodFrontend({
      bloodFrontend: { launch, recordFallback },
      backendHost: { callService: async () => null },
      ownerLease: createLease(),
      rootDir: "/tmp/poracode-root",
      channel: "stable",
      showOnReady: false,
      isQuitting: () => false,
      openElectronStartupWindow: open,
      showAndFocusElectronWindow: show,
      onCleanExit: vi.fn<() => void>(),
    });
    expect(show).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
  });

  it("does not launch or open a fallback window if the app starts quitting while fetching bootstrap", async () => {
    let quitting = false;
    const launch = vi.fn<LaunchFn>();
    const recordFallback = vi.fn<RecordFallbackFn>();
    const openElectronStartupWindow = vi.fn<() => void>();
    const callService = vi.fn<BootstrapCallFn>(async () => {
      quitting = true;
      return null;
    });

    await launchManagedBloodFrontend({
      bloodFrontend: { launch, recordFallback },
      backendHost: { callService },
      ownerLease: createLease(),
      rootDir: "/tmp/poracode-root",
      channel: "nightly",
      showOnReady: true,
      isQuitting: () => quitting,
      openElectronStartupWindow,
      showAndFocusElectronWindow: vi.fn<() => void>(),
      onCleanExit: vi.fn<() => void>(),
    });

    expect(launch).not.toHaveBeenCalled();
    expect(recordFallback).not.toHaveBeenCalled();
    expect(openElectronStartupWindow).not.toHaveBeenCalled();
  });

  it("keeps --start-hidden post-ready fallback hidden when never shown, and focuses when user requested show", async () => {
    const launch = vi.fn<LaunchFn>(async () => ({ launched: true }));
    const recordFallback = vi.fn<RecordFallbackFn>();
    const openElectronStartupWindow = vi.fn<() => void>();
    const showAndFocusElectronWindow = vi.fn<() => void>();
    const callService = vi.fn<BootstrapCallFn>(async () => ({
      endpoint: "http://127.0.0.1:41234/",
      pairingUrl: "http://127.0.0.1:41234/#token=hidden-secret",
    }));

    await launchManagedBloodFrontend({
      bloodFrontend: { launch, recordFallback },
      backendHost: { callService },
      ownerLease: createLease(),
      rootDir: "/tmp/poracode-root",
      channel: "nightly",
      showOnReady: false,
      isQuitting: () => false,
      openElectronStartupWindow,
      showAndFocusElectronWindow,
      onCleanExit: vi.fn<() => void>(),
    });

    const onFallback = launch.mock.calls[0]![0].onFallback!;

    // Hidden child crashes post-ready before ever shown -> stay hidden via openElectronStartupWindow.
    onFallback({
      reason: "crashed",
      detail: "hidden crash",
      afterReady: true,
      wasVisible: false,
    });
    expect(openElectronStartupWindow).toHaveBeenCalledOnce();
    expect(showAndFocusElectronWindow).not.toHaveBeenCalled();

    // Pre-ready failure after user clicked Show on a --start-hidden launch -> show and focus Electron.
    onFallback({
      reason: "timeout",
      detail: "timed out",
      afterReady: false,
      wasVisible: true,
    });
    expect(showAndFocusElectronWindow).toHaveBeenCalledOnce();
  });
});

it("joins delegated retirement before an update", async () => {
  const { desktopApp } = await import("./desktopAppState");
  const previous = desktopApp.bloodFrontend;
  const quitting = desktopApp.isQuitting;
  const pending = Promise.resolve();
  try {
    desktopApp.bloodFrontend = { dispose: () => pending } as typeof previous;
    expect(prepareDesktopUpdate()).toBe(pending);
    expect(desktopApp.isQuitting).toBe(true);
  } finally {
    desktopApp.bloodFrontend = previous;
    desktopApp.isQuitting = quitting;
  }
});

it("recovers a visible Electron fallback when install fails after delegated retirement", async () => {
  const { desktopApp } = await import("./desktopAppState");
  const { restoreDesktopAfterFailedInstall } = await import("./desktopAppReady");
  const previous = desktopApp.bloodFrontend;
  const quitting = desktopApp.isQuitting;
  const show = vi.fn<() => void>();
  try {
    desktopApp.bloodFrontend = { dispose: async () => {} } as typeof previous;
    await prepareDesktopUpdate();
    restoreDesktopAfterFailedInstall(show);
    expect(desktopApp.isQuitting).toBe(false);
    expect(show).toHaveBeenCalledOnce();
  } finally {
    desktopApp.bloodFrontend = previous;
    desktopApp.isQuitting = quitting;
  }
});

it("refreshes the tray on entering a download but only streams subsequent ticks to Blood", async () => {
  const { desktopApp } = await import("./desktopAppState");
  const { desktopUpdateProjection } = await import("./desktopAppReady");
  const previous = desktopApp.bloodFrontend;
  const tray = desktopApp.tray;
  const refreshMenu = vi.fn<() => void>();
  const sendUpdateStatus = vi.fn<(status: unknown) => void>();
  try {
    desktopApp.tray = { refreshMenu } as unknown as typeof tray;
    desktopApp.bloodFrontend = { sendUpdateStatus } as unknown as typeof previous;
    const send = desktopUpdateProjection();
    send({ type: "update-available", version: "3.0.0" });
    for (const percent of [0, 20, 40])
      send({ type: "downloading", percent, total: 100, transferred: percent, bytesPerSecond: 1 });
    expect(refreshMenu).toHaveBeenCalledTimes(2);
    expect(sendUpdateStatus).toHaveBeenCalledTimes(4);
  } finally {
    desktopApp.bloodFrontend = previous;
    desktopApp.tray = tray;
  }
});
