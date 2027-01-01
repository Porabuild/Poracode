import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// One stable `app` for the whole file: the electron mock is evaluated once per
// file, so modules re-imported after `vi.resetModules()` keep this instance.
const mocks = vi.hoisted(() => {
  const order: string[] = [];
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const app = {
    getPath: () => "/poracode-lifecycle-test/userData",
    quit: vi.fn<() => void>(() => void order.push("quit")),
    on(event: string, listener: (event: unknown) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
    },
    emit(event: string, payload: unknown) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
    },
    removeAllListeners() {
      listeners.clear();
    },
  };
  return {
    app,
    order,
    concealAppUiForQuit: vi.fn<() => void>(),
    ensureMainWindow: vi.fn<() => BrowserWindow>(),
    saveWindowBounds: vi.fn<() => void>(),
    showAndFocusWindow: vi.fn<() => void>(),
  };
});

vi.mock("electron", () => ({ app: mocks.app, safeStorage: {} }));
vi.mock("./tray", () => ({ createTray: vi.fn<() => unknown>() }));
vi.mock("./sleepInhibitor", () => ({
  createSleepInhibitor: () => ({ setActive: vi.fn<() => void>(), dispose: vi.fn<() => void>() }),
  createScreenLockInhibitor: () => ({
    setActive: vi.fn<() => void>(),
    dispose: vi.fn<() => void>(),
  }),
}));
vi.mock("@/shared/hostOwnership/nativeSecretKey", () => ({
  HostCredentialAdoptionService: class {},
}));
vi.mock("./diagnostics/sentry", () => ({ captureMainException: vi.fn<() => void>() }));
vi.mock("./window/createMainWindow", () => ({ saveWindowBounds: mocks.saveWindowBounds }));
vi.mock("./window/quitUiConceal", () => ({ concealAppUiForQuit: mocks.concealAppUiForQuit }));
vi.mock("./window/showAndFocusWindow", () => ({ showAndFocusWindow: mocks.showAndFocusWindow }));
vi.mock("./desktopAppWindows", () => ({
  ensureMainWindow: mocks.ensureMainWindow,
  openThreadFromTray: vi.fn<() => void>(),
  toggleQuickComposerWindow: vi.fn<() => void>(),
}));

let registerDesktopAppLifecycle: (typeof import("./desktopAppLifecycle"))["registerDesktopAppLifecycle"];
let desktopApp: (typeof import("./desktopAppState"))["desktopApp"];

beforeEach(async () => {
  vi.resetModules();
  mocks.app.removeAllListeners();
  mocks.app.quit.mockReset();
  mocks.order.length = 0;
  mocks.concealAppUiForQuit.mockReset().mockImplementation(() => void mocks.order.push("conceal"));
  mocks.saveWindowBounds.mockReset().mockImplementation(() => void mocks.order.push("bounds"));
  mocks.showAndFocusWindow.mockReset();
  mocks.ensureMainWindow.mockReset();
  ({ registerDesktopAppLifecycle } = await import("./desktopAppLifecycle"));
  ({ desktopApp } = await import("./desktopAppState"));
  desktopApp.isQuitting = false;
  desktopApp.mainWindow = { isDestroyed: () => false } as unknown as BrowserWindow;
});

afterEach(() => {
  vi.restoreAllMocks();
});

function registerLifecycle(): void {
  registerDesktopAppLifecycle({
    backendHost: { disposeAsync: async () => undefined },
    shellState: { close: async () => undefined },
    ssh: { dispose: async () => undefined },
    disposeBrowserGateway: async () => undefined,
    autoUpdater: { initialize: () => undefined },
    supervisorPath: "/unused/supervisor.cjs",
  } as unknown as Parameters<typeof registerDesktopAppLifecycle>[0]);
}

function quitEvent(): { preventDefault: ReturnType<typeof vi.fn<() => void>> } {
  return { preventDefault: vi.fn<() => void>() };
}

describe("development sidecar watch", () => {
  it("restarts the supervisor for new contents, not for other file changes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "poracode-lifecycle-"));
    const supervisorPath = join(dir, "sidecarEntry.cjs");
    const written = new Date("2026-01-01T00:00:00Z");
    writeFileSync(supervisorPath, "one");
    utimesSync(supervisorPath, written, written);
    let notify: (() => void) | undefined;
    vi.doMock("node:fs", async (importOriginal) => ({
      ...(await importOriginal<typeof import("node:fs")>()),
      watch: (_path: string, listener: () => void) => void (notify = listener),
    }));
    vi.doMock("./desktopAppState", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./desktopAppState")>()),
      isDev: true,
    }));
    vi.useFakeTimers();
    try {
      vi.resetModules();
      const lifecycle = await import("./desktopAppLifecycle");
      const restartSupervisor = vi.fn<() => Promise<void>>(async () => undefined);
      lifecycle.registerDesktopAppLifecycle({
        backendHost: { restartSupervisor },
        supervisorPath,
      } as unknown as Parameters<typeof registerDesktopAppLifecycle>[0]);

      notify?.();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(restartSupervisor).not.toHaveBeenCalled();

      writeFileSync(supervisorPath, "two");
      notify?.();
      notify?.();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(restartSupervisor).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      vi.doUnmock("node:fs");
      vi.doUnmock("./desktopAppState");
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("before-quit", () => {
  it("prevents a second quit while backend cleanup is pending", async () => {
    const stop = Promise.withResolvers<void>();
    desktopApp.bloodFrontend = {
      dispose: () => stop.promise,
    } as unknown as typeof desktopApp.bloodFrontend;
    registerLifecycle();
    mocks.app.emit("before-quit", quitEvent());
    const second = quitEvent();
    mocks.app.emit("before-quit", second);
    expect(second.preventDefault).toHaveBeenCalledOnce();
    expect(mocks.app.quit).not.toHaveBeenCalled();
    stop.resolve();
    await vi.waitFor(() => expect(mocks.app.quit).toHaveBeenCalledOnce());
  });
  it("takes the UI off screen first and quits only after the shutdown joined", async () => {
    registerLifecycle();
    const event = quitEvent();

    mocks.app.emit("before-quit", event);

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(desktopApp.isQuitting).toBe(true);
    expect(mocks.order).toEqual(["bounds", "conceal"]);
    await vi.waitFor(() => expect(mocks.app.quit).toHaveBeenCalledOnce());
    expect(mocks.order).toEqual(["bounds", "conceal", "quit"]);
  });

  it("still quits when a shutdown participant never settles", async () => {
    vi.useFakeTimers();
    try {
      registerLifecycle();
      mocks.app.emit("before-quit", quitEvent());
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mocks.concealAppUiForQuit).toHaveBeenCalledOnce();
      expect(mocks.app.quit).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("still exits when a teardown step throws after the UI left", async () => {
    const { captureMainException } = await import("./diagnostics/sentry");
    registerLifecycle();
    const failure = new Error("tray teardown failed");
    desktopApp.tray = {
      destroy: () => {
        throw failure;
      },
    } as unknown as typeof desktopApp.tray;

    mocks.app.emit("before-quit", quitEvent());

    await vi.waitFor(() => expect(mocks.app.quit).toHaveBeenCalledOnce());
    expect(mocks.order).toEqual(["bounds", "conceal", "quit"]);
    expect(captureMainException).toHaveBeenCalledExactlyOnceWith(failure, {
      "poracode.feature_area": "main-shutdown",
    });
  });

  it("retires the credential offer with its shared listeners even if UI teardown fails", async () => {
    registerLifecycle();
    const adoption = { dispose: async () => undefined };
    const dispose = vi.fn<(offer: typeof adoption) => Promise<void>>(async () => undefined);
    desktopApp.hostCredentialAdoption = adoption as typeof desktopApp.hostCredentialAdoption;
    desktopApp.hostServices = { dispose } as unknown as typeof desktopApp.hostServices;
    mocks.concealAppUiForQuit.mockImplementationOnce(() => {
      throw new Error("could not conceal UI");
    });

    mocks.app.emit("before-quit", quitEvent());

    await vi.waitFor(() => expect(mocks.app.quit).toHaveBeenCalledOnce());
    expect(dispose).toHaveBeenCalledExactlyOnceWith(adoption);
  });

  it("still exits when the last step before the exit fails", async () => {
    const { captureMainException } = await import("./diagnostics/sentry");
    registerLifecycle();
    const failure = new Error("diagnostics teardown failed");
    desktopApp.performanceDiagnostics = {
      stop: () => Promise.reject(failure),
    } as unknown as typeof desktopApp.performanceDiagnostics;

    mocks.app.emit("before-quit", quitEvent());

    await vi.waitFor(() => expect(mocks.app.quit).toHaveBeenCalledOnce());
    expect(mocks.order).toEqual(["bounds", "conceal", "quit"]);
    expect(captureMainException).toHaveBeenCalledExactlyOnceWith(failure, {
      "poracode.feature_area": "main-shutdown",
    });
  });

  it("runs its cleanup once across the repeated before-quit of a deferred exit", async () => {
    registerLifecycle();
    mocks.app.emit("before-quit", quitEvent());
    await vi.waitFor(() => expect(mocks.app.quit).toHaveBeenCalledOnce());
    const again = quitEvent();

    // The second app.quit() re-emits before-quit; it must pass through.
    mocks.app.emit("before-quit", again);

    expect(again.preventDefault).not.toHaveBeenCalled();
    expect(mocks.concealAppUiForQuit).toHaveBeenCalledOnce();
    expect(mocks.saveWindowBounds).toHaveBeenCalledOnce();
  });
});

it("forwards tray Show to the managed frontend and ignores late Show while quitting", async () => {
  const { createTray } = await import("./tray");
  vi.mocked(createTray).mockReturnValue({
    available: true,
    destroy: () => undefined,
    refreshMenu: () => undefined,
    setQuickComposerShortcut: () => undefined,
  });
  const { createDesktopTray } = await import("./desktopAppLifecycle");
  const focus = vi.fn<() => boolean>(() => true);
  desktopApp.bloodFrontend = { focus } as unknown as typeof desktopApp.bloodFrontend;
  const updater = {
    initialize: vi.fn<() => void>(),
    getStatus: vi.fn<import("./updates/autoUpdater").AutoUpdaterController["getStatus"]>(
      () => null,
    ),
    checkForUpdate: vi.fn<() => Promise<void>>(async () => {}),
    startUpdateDownload: vi.fn<() => Promise<void>>(async () => {}),
    installUpdate: vi.fn<() => void>(),
  };
  await createDesktopTray(
    {
      getProjects: () => [],
      getThreads: () => [],
      refresh: async () => undefined,
    },
    updater,
  );
  const tray = vi.mocked(createTray).mock.calls[0]![0];
  expect(tray.updateItem!().label).toBe("Check for Updates…");
  tray.updateItem!().click();
  expect(updater.checkForUpdate).toHaveBeenCalledOnce();
  updater.getStatus.mockReturnValue({ type: "downloaded", version: "2.2.0" });
  const install = tray.updateItem!();
  expect(install.label).toBe("Install Update v2.2.0");
  install.click();
  updater.getStatus.mockReturnValue({ type: "checking" });
  install.click();
  expect(updater.installUpdate).toHaveBeenCalledOnce();
  expect(tray.updateItem!()).toMatchObject({ label: "Checking…", enabled: false });
  updater.getStatus.mockReturnValue({ type: "update-available", version: "2.3.0" });
  expect(tray.updateItem!()).toMatchObject({ label: "Downloading update", enabled: false });
  updater.getStatus.mockReturnValue({
    type: "downloading",
    percent: 25,
    transferred: 1,
    total: 4,
    bytesPerSecond: 1,
  });
  expect(tray.updateItem!()).toMatchObject({ label: "Downloading update", enabled: false });
  tray.onShow();
  tray.onQuit();
  tray.onShow();
  expect(focus).toHaveBeenCalledOnce();
  expect(mocks.ensureMainWindow).not.toHaveBeenCalled();
});

describe("activate", () => {
  it("ignores a Dock click while the app is quitting", () => {
    registerLifecycle();
    desktopApp.isQuitting = true;

    mocks.app.emit("activate", undefined);

    expect(mocks.showAndFocusWindow).not.toHaveBeenCalled();
    expect(mocks.ensureMainWindow).not.toHaveBeenCalled();
  });

  it("brings the main window back while the app is running", () => {
    registerLifecycle();
    mocks.app.emit("activate", undefined);

    expect(mocks.showAndFocusWindow).toHaveBeenCalledExactlyOnceWith(desktopApp.mainWindow);
  });

  it("focuses an active Blood Frontend on activate instead of opening Electron", () => {
    registerLifecycle();
    const focus = vi.fn<() => boolean>(() => true);
    desktopApp.bloodFrontend = { focus } as unknown as typeof desktopApp.bloodFrontend;

    mocks.app.emit("activate", undefined);

    expect(focus).toHaveBeenCalledOnce();
    expect(mocks.showAndFocusWindow).not.toHaveBeenCalled();
    expect(mocks.ensureMainWindow).not.toHaveBeenCalled();
  });

  it("disposes the Blood Frontend child during before-quit shutdown", async () => {
    registerLifecycle();
    const dispose = vi.fn<() => Promise<void>>(async () => undefined);
    desktopApp.bloodFrontend = { dispose } as unknown as typeof desktopApp.bloodFrontend;

    mocks.app.emit("before-quit", quitEvent());

    await vi.waitFor(() => expect(mocks.app.quit).toHaveBeenCalledOnce());
    expect(dispose).toHaveBeenCalledOnce();
    expect(desktopApp.bloodFrontend).toBeNull();
  });
});

it("reads the delegated tray labels from the selected Blood catalog and tolerates older packages", async () => {
  const { trayUpdateLabels } = await import("./desktopAppLifecycle");
  const dir = mkdtempSync(join(tmpdir(), "poracode-tray-"));
  try {
    expect((await trayUpdateLabels(dir, "de")).check).toBe("Suchen Sie nach Updates");
    const locales = join(dir, "blood-frontend", "assets", "locales");
    mkdirSync(locales, { recursive: true });
    writeFileSync(
      join(locales, "de.json"),
      JSON.stringify({
        format: 1,
        locale: "de",
        messages: {
          "Check for updates": "Nach Updates suchen",
          "Install v{version}": "v{version} installieren",
        },
      }),
    );
    expect(await trayUpdateLabels(dir, "de")).toEqual({
      check: "Nach Updates suchen",
      checking: "Wird überprüft…",
      download: "Update wird heruntergeladen",
      install: "v{version} installieren",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps Electron-only tray text in sync with all non-English renderer catalogs", async () => {
  const { trayUpdateMessages } = await import("./i18n/trayUpdateMessages");
  const { parsePoMessages } = await import("../../scripts/generate-main-promotion-messages.mjs");
  const { readFileSync } = await import("node:fs");
  for (const [locale, labels] of Object.entries(trayUpdateMessages)) {
    const messages = parsePoMessages(
      readFileSync(join("src/renderer/locales", locale, "messages.po"), "utf8"),
      locale,
    );
    expect(labels).toEqual({
      check: messages.get("Check for updates"),
      checking: messages.get("Checking…"),
      download: messages.get("Downloading update"),
      install: messages.get("Install v{version}"),
    });
  }
});

it("discards obsolete tray catalog completions on a live language switch", async () => {
  const { createTray } = await import("./tray");
  const { createDesktopTray } = await import("./desktopAppLifecycle");
  const refreshMenu = vi.fn<() => void>();
  const tray: import("./tray").TrayHandle = {
    available: true,
    destroy: vi.fn<() => void>(),
    refreshMenu,
    setQuickComposerShortcut: vi.fn<() => void>(),
  };
  vi.mocked(createTray).mockReturnValue(tray);
  const updater = {
    initialize: vi.fn<() => void>(),
    getStatus: () => null,
    checkForUpdate: async () => {},
    startUpdateDownload: async () => {},
    installUpdate: vi.fn<() => void>(),
  };
  const dir = mkdtempSync(join(tmpdir(), "poracode-locale-"));
  try {
    await createDesktopTray(
      { refresh: async () => {}, getProjects: () => [], getThreads: () => [] },
      updater,
      { resources: dir, setting: "de" },
    );
    const menu = vi.mocked(createTray).mock.calls.at(-1)![0];
    tray.setUpdateLocale!("en");
    await vi.waitFor(() => expect(refreshMenu).toHaveBeenCalledOnce());
    expect(menu.updateItem!().label).toBe("Check for Updates…");
    tray.setUpdateLocale!("es");
    await vi.waitFor(() => expect(menu.updateItem!().label).toBe("Buscar actualizaciones"));
    expect(refreshMenu).toHaveBeenCalledTimes(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
