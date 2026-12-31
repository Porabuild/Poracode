import type { App, BrowserWindow, Dialog } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  app: {
    commandLine: { appendSwitch: vi.fn<App["commandLine"]["appendSwitch"]>() },
    userAgentFallback: "Poracode/2.0.0 Electron/44.4.4",
    getPath: vi.fn<App["getPath"]>(() => "/profiles/poracode"),
    getVersion: vi.fn<App["getVersion"]>(() => "2.0.0"),
    requestSingleInstanceLock: vi.fn<App["requestSingleInstanceLock"]>(() => false),
    isReady: vi.fn<App["isReady"]>(() => true),
    on: vi.fn<(event: string, listener: (...args: unknown[]) => void) => void>(),
    whenReady: vi.fn<App["whenReady"]>(() => Promise.resolve()),
    quit: vi.fn<App["quit"]>(),
  },
  dialog: { showErrorBox: vi.fn<Dialog["showErrorBox"]>() },
  window: {
    isMinimized: vi.fn<BrowserWindow["isMinimized"]>(() => false),
    isVisible: vi.fn<BrowserWindow["isVisible"]>(() => false),
    restore: vi.fn<BrowserWindow["restore"]>(),
    show: vi.fn<BrowserWindow["show"]>(),
    focus: vi.fn<BrowserWindow["focus"]>(),
  },
  desktopApp: {
    poracodePaths: { settingsPath: "/profiles/poracode/shared-settings.json" },
    standaloneAttachShellState: null,
    deferredStandaloneProbe: null,
    bloodFrontend: null as {
      focus: () => boolean;
      dispose: () => Promise<void>;
      isActive: boolean;
      isLaunching?: boolean;
    } | null,
    isQuitting: false,
  },
  reportSingleInstanceRefusal: vi.fn<(userDataDir: string) => string>(),
  ensureMainWindow: vi.fn<() => Partial<BrowserWindow>>(),
  showAndFocusWindow: vi.fn<(win: Partial<BrowserWindow>) => void>((win) => {
    if (win.isMinimized?.()) win.restore?.();
    if (!win.isVisible?.()) win.show?.();
    win.focus?.();
  }),
  startDesktopApp: vi.fn<() => Promise<void>>(),
  registerSchemesAsPrivileged: vi.fn<(schemes: Electron.CustomScheme[]) => void>(),
}));

vi.mock("electron", () => ({
  app: mocks.app,
  dialog: mocks.dialog,
  protocol: { registerSchemesAsPrivileged: mocks.registerSchemesAsPrivileged },
}));
vi.mock("@/shared/diagnostics/nodePerformanceDiagnostics", () => ({
  startNodePerformanceDiagnostics: () => null,
}));
vi.mock("@/shared/host/poracodeData", () => ({}));
vi.mock("./attachments/localFiles", () => ({
  LOCAL_FILE_PRIVILEGED_SCHEMES: [
    {
      scheme: "poracode-local",
      privileges: {
        standard: true,
        secure: true,
        corsEnabled: true,
        supportFetchAPI: true,
        stream: true,
      },
    },
    {
      scheme: "lightcode-local",
      privileges: {
        standard: true,
        secure: true,
        corsEnabled: true,
        supportFetchAPI: true,
        stream: true,
      },
    },
  ],
}));
vi.mock("./browser/picker/pickerProtocol", () => ({
  PICKER_PRIVILEGED_SCHEME: {
    scheme: "poracode-picker",
    privileges: { standard: false, secure: true, supportFetchAPI: true },
  },
}));
vi.mock("./window/showAndFocusWindow", () => ({
  showAndFocusWindow: mocks.showAndFocusWindow,
}));
vi.mock("./diagnostics/appMetricsSample", () => ({ sampleElectronAppMetrics: () => [] }));
vi.mock("./startupFailureDialog", () => ({ handleStartupFailure: () => undefined }));
vi.mock("./singleInstanceRefusal", () => ({
  reportSingleInstanceRefusal: mocks.reportSingleInstanceRefusal,
}));
vi.mock("@/shared/host/sharedSettingsFile", () => ({
  readSharedSettingsFile: () => ({ launchAtStartup: true, startMinimized: true }),
}));
vi.mock("./diagnostics/sentry", () => ({
  captureMainException: () => undefined,
  initializeMainSentry: () => false,
}));
vi.mock("./mockKeychain", () => ({ shouldUseMockKeychain: () => false }));
vi.mock("./processStdio", () => ({ installProcessStdioErrorHandlers: () => undefined }));
vi.mock("@/shared/hostOwnership/hostDataFence", () => ({}));
vi.mock("@/shared/hostOwnership/hostOwnerLease", () => ({}));
vi.mock("@/shared/hostOwnership/hostRootManifest", () => ({}));
vi.mock("@/shared/hostOwnership/promoteDesktopRoot", () => ({}));
vi.mock("./backend/standaloneAttachBootstrap", () => ({
  resolveDesktopBaseDir: () => "/profiles/poracode",
  shouldDeferLeaseForAttachProbe: () => true,
}));
vi.mock("./backend/desktopOwnerAdmission", () => ({}));
vi.mock("./desktopAppState", () => ({
  baseDirOverride: undefined,
  channel: "stable",
  defaultElectronUserDataDir: "/profiles/poracode",
  desktopApp: mocks.desktopApp,
  isDev: false,
  preserveLegacySafeStorageIdentity: false,
}));
vi.mock("./desktopAppWindows", () => ({ ensureMainWindow: mocks.ensureMainWindow }));
vi.mock("./desktopAppReady", () => ({ startDesktopApp: mocks.startDesktopApp }));

beforeEach(() => {
  vi.resetModules();
  vi.spyOn(process, "on").mockReturnValue(process);
  mocks.app.requestSingleInstanceLock.mockReturnValue(false);
  mocks.desktopApp.isQuitting = false;
  mocks.desktopApp.bloodFrontend = null;
  mocks.window.isMinimized.mockReturnValue(false);
  mocks.window.isVisible.mockReturnValue(false);
  mocks.ensureMainWindow.mockReturnValue(mocks.window);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("desktop single-instance launch", () => {
  it("exits a second launch without showing an error or starting another app", async () => {
    await import("./main");

    expect(mocks.app.requestSingleInstanceLock).toHaveBeenCalledOnce();
    expect(mocks.reportSingleInstanceRefusal).toHaveBeenCalledWith("/profiles/poracode");
    expect(mocks.app.quit).toHaveBeenCalledOnce();
    expect(mocks.dialog.showErrorBox).not.toHaveBeenCalled();
    expect(mocks.app.whenReady).not.toHaveBeenCalled();
    expect(mocks.startDesktopApp).not.toHaveBeenCalled();
    expect(mocks.ensureMainWindow).not.toHaveBeenCalled();
  });

  it.each([
    { state: "hidden in the tray", minimized: false, visible: false },
    { state: "minimized", minimized: true, visible: true },
  ])("restores and focuses the running window when $state", async ({ minimized, visible }) => {
    mocks.app.requestSingleInstanceLock.mockReturnValue(true);
    mocks.window.isMinimized.mockReturnValue(minimized);
    mocks.window.isVisible.mockReturnValue(visible);
    await import("./main");

    const onSecondInstance = mocks.app.on.mock.calls.find(([event]) => event === "second-instance");
    expect(onSecondInstance).toBeDefined();
    onSecondInstance![1]({}, ["poracode.exe"]);

    await vi.waitFor(() => {
      expect(mocks.ensureMainWindow).toHaveBeenCalledOnce();
    });
    expect(mocks.window.restore).toHaveBeenCalledTimes(minimized ? 1 : 0);
    expect(mocks.window.show).toHaveBeenCalledTimes(visible ? 0 : 1);
    expect(mocks.window.focus).toHaveBeenCalledOnce();
    expect(mocks.dialog.showErrorBox).not.toHaveBeenCalled();
    expect(mocks.app.quit).not.toHaveBeenCalled();
  });

  it("brings nothing back on screen while the running instance is quitting", async () => {
    mocks.app.requestSingleInstanceLock.mockReturnValue(true);
    mocks.desktopApp.isQuitting = true;
    await import("./main");

    const onSecondInstance = mocks.app.on.mock.calls.find(([event]) => event === "second-instance");
    expect(onSecondInstance).toBeDefined();
    onSecondInstance![1]({}, ["poracode.exe"]);
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.ensureMainWindow).not.toHaveBeenCalled();
    expect(mocks.window.show).not.toHaveBeenCalled();
    expect(mocks.window.focus).not.toHaveBeenCalled();
  });

  it("focuses an active Blood Frontend on second-instance instead of opening Electron", async () => {
    mocks.app.requestSingleInstanceLock.mockReturnValue(true);
    const focus = vi.fn<() => boolean>(() => true);
    mocks.desktopApp.bloodFrontend = {
      focus,
      dispose: async () => undefined,
      isActive: true,
    };
    await import("./main");

    const onSecondInstance = mocks.app.on.mock.calls.find(([event]) => event === "second-instance");
    expect(onSecondInstance).toBeDefined();
    onSecondInstance![1]({}, ["poracode"]);

    await vi.waitFor(() => {
      expect(focus).toHaveBeenCalledOnce();
    });
    expect(mocks.ensureMainWindow).not.toHaveBeenCalled();
    expect(mocks.window.focus).not.toHaveBeenCalled();
  });

  it.each(["poracode", "PORACODE"])(
    "defers a %s URL until startup and only requests focus",
    async (scheme) => {
      mocks.app.requestSingleInstanceLock.mockReturnValue(true);
      const focus = vi.fn<() => boolean>(() => true);
      mocks.desktopApp.bloodFrontend = { focus, dispose: async () => undefined, isActive: true };
      const gate = Promise.withResolvers<void>();
      mocks.startDesktopApp.mockReturnValueOnce(gate.promise);
      await import("./main");
      const open = mocks.app.on.mock.calls.find(([event]) => event === "open-url")?.[1];
      const preventDefault = vi.fn<() => void>();
      open?.({ preventDefault }, "https://example.com");
      open?.({ preventDefault }, `${scheme}://open/#token=private`);
      expect(focus).not.toHaveBeenCalled();
      gate.resolve();
      await vi.waitFor(() => expect(focus).toHaveBeenCalledExactlyOnceWith());
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(mocks.ensureMainWindow).not.toHaveBeenCalled();
    },
  );

  it("keeps a launching frontend alive on window-all-closed without a tray", async () => {
    mocks.app.requestSingleInstanceLock.mockReturnValue(true);
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      mocks.desktopApp.bloodFrontend = {
        focus: () => true,
        dispose: async () => undefined,
        isActive: false,
        isLaunching: true,
      };
      await import("./main");
      const close = mocks.app.on.mock.calls.find(([event]) => event === "window-all-closed")![1];
      close();
      expect(mocks.app.quit).not.toHaveBeenCalled();
      mocks.desktopApp.bloodFrontend = null;
      mocks.desktopApp.isQuitting = true;
      close();
      expect(mocks.app.quit).not.toHaveBeenCalled();
      mocks.desktopApp.isQuitting = false;
      close();
      expect(mocks.app.quit).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
    }
  });

  it("defers second-instance window creation until startDesktopApp completes", async () => {
    mocks.app.requestSingleInstanceLock.mockReturnValue(true);
    let resolveStartup!: () => void;
    const startupGate = new Promise<void>((resolve) => {
      resolveStartup = resolve;
    });
    mocks.startDesktopApp.mockReturnValueOnce(startupGate);
    await import("./main");

    const onSecondInstance = mocks.app.on.mock.calls.find(([event]) => event === "second-instance");
    expect(onSecondInstance).toBeDefined();
    onSecondInstance![1]({}, ["poracode.exe"]);
    await vi.waitFor(() => {
      expect(mocks.startDesktopApp).toHaveBeenCalledOnce();
    });

    expect(mocks.ensureMainWindow).not.toHaveBeenCalled();

    resolveStartup();
    await vi.waitFor(() => {
      expect(mocks.ensureMainWindow).toHaveBeenCalledOnce();
    });
  });

  it.runIf(process.platform === "win32")(
    "keeps an automatic startup launch minimized when configured",
    async () => {
      mocks.app.requestSingleInstanceLock.mockReturnValue(true);
      await import("./main");

      const onSecondInstance = mocks.app.on.mock.calls.find(
        ([event]) => event === "second-instance",
      );
      expect(onSecondInstance).toBeDefined();
      onSecondInstance![1]({}, ["poracode.exe", "--startup"]);
      await Promise.resolve();
      await Promise.resolve();

      expect(mocks.ensureMainWindow).not.toHaveBeenCalled();
      expect(mocks.window.focus).not.toHaveBeenCalled();
      expect(mocks.dialog.showErrorBox).not.toHaveBeenCalled();
    },
  );

  it("registers all privileged custom schemes in one registerSchemesAsPrivileged call", async () => {
    mocks.app.requestSingleInstanceLock.mockReturnValue(true);
    await import("./main");

    expect(mocks.registerSchemesAsPrivileged).toHaveBeenCalledOnce();
    const [schemes] = mocks.registerSchemesAsPrivileged.mock.calls[0]!;
    expect(schemes.map((entry) => entry.scheme)).toEqual([
      "poracode-local",
      "lightcode-local",
      "poracode-picker",
    ]);
    expect(schemes[0]?.privileges).toMatchObject({
      standard: true,
      secure: true,
      corsEnabled: true,
      supportFetchAPI: true,
      stream: true,
    });
  });
});
