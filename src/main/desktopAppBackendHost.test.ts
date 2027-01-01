import { encodePortableCrossHostThreadReference } from "@/shared/contracts/appCrossHostThreadRead";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSharedSettings } from "@/shared/settings";
import { IPC_EVENT_CHANNELS } from "@/shared/ipc";
import type { RemoteThreadCommand } from "@/shared/contracts";
import type { BackendNativeEvent, BackendNativeRequest } from "@/shared/backendHostProtocol";
import type { closeLocalPort, listLocalPorts } from "@/shared/host/localPorts";

const hoisted = vi.hoisted(() => ({
  clientOptions: null as Record<string, unknown> | null,
  ensureReadyMainWindowForDesktopAction: vi.fn<(options: { show: boolean }) => Promise<unknown>>(
    async () => null,
  ),
  openThreadFromTray: vi.fn<() => void>(),
  syncRendererWindowPresence: vi.fn<() => void>(),
  listLocalPorts: vi.fn<typeof listLocalPorts>(),
  closeLocalPort: vi.fn<typeof closeLocalPort>(),
  openExternal: vi.fn<(url: string) => Promise<void>>(),
  callDatabase: vi.fn<(name: string, payload: unknown) => Promise<unknown>>(async () => []),
  refreshMenu: vi.fn<() => void>(),
  readSharedSettingsFile: vi.fn<() => { notificationSound: boolean }>(() => ({
    notificationSound: true,
  })),
  showUserNotificationFallback: vi.fn<(...args: unknown[]) => boolean>(() => true),
  requestDesktopMemorySync: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
    type: "not-started",
    message: "unavailable",
  })),
  requestDesktopCrossHostThreadRead: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
    type: "not-started",
    message: "unavailable",
  })),
  requestDesktopProviderLogin: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
    type: "not-started",
    message: "unavailable",
  })),
}));

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn<() => string>(() => "C:/poracode-backend-host-test/userData"),
    isPackaged: false,
  },
  ipcMain: { handle: vi.fn<() => void>() },
  shell: { openExternal: hoisted.openExternal },
}));
vi.mock("@/shared/host/localPorts", () => ({
  listLocalPorts: hoisted.listLocalPorts,
  closeLocalPort: hoisted.closeLocalPort,
}));
vi.mock("@/shared/host/sharedSettingsFile", () => ({
  readSharedSettingsFile: hoisted.readSharedSettingsFile,
}));

vi.mock("./sleepInhibitor", () => ({
  createSleepInhibitor: vi.fn<() => { setActive(): void; dispose(): void }>(() => ({
    setActive: vi.fn<() => void>(),
    dispose: vi.fn<() => void>(),
  })),
  createScreenLockInhibitor: vi.fn<() => { setActive(): void; dispose(): void }>(() => ({
    setActive: vi.fn<() => void>(),
    dispose: vi.fn<() => void>(),
  })),
}));

vi.mock("./backend/BackendHostClient", () => ({
  BackendHostClient: class {
    callDatabase = hoisted.callDatabase;
    constructor(options: Record<string, unknown>) {
      hoisted.clientOptions = options;
    }
  },
}));

vi.mock("./backend/BackendStateStore", () => ({
  BackendStateStore: class {
    preload = vi.fn<() => Promise<void>>(async () => {});
  },
}));

vi.mock("./backend/desktopBackendInitialize", () => ({
  buildDesktopBackendInitialize: vi.fn<() => void>(),
}));

vi.mock("./backend/desktopActionBroker", () => ({
  requestDesktopExperiment: vi.fn<() => Promise<unknown>>(async () => null),
  requestDesktopMemorySync: hoisted.requestDesktopMemorySync,
  requestDesktopCrossHostThreadRead: hoisted.requestDesktopCrossHostThreadRead,
  requestDesktopProviderLogin: hoisted.requestDesktopProviderLogin,
}));

vi.mock("./desktopAppWindows", () => ({
  ensureReadyMainWindowForDesktopAction: hoisted.ensureReadyMainWindowForDesktopAction,
  openThreadFromTray: hoisted.openThreadFromTray,
  syncRendererWindowPresence: hoisted.syncRendererWindowPresence,
}));

vi.mock("./desktopAppShell", () => ({
  applyThreadActivity: vi.fn<() => void>(),
  handleSharedSettingsChanged: vi.fn<() => void>(),
  resetThreadActivity: vi.fn<() => void>(),
  updatePowerSaveBlocker: vi.fn<() => void>(),
}));

vi.mock("./diagnostics/sentry", () => ({
  captureMainException: vi.fn<() => void>(),
}));

vi.mock("./osNotifications", () => ({
  showOsNotification: vi.fn<() => void>(),
  showUserNotificationFallback: hoisted.showUserNotificationFallback,
}));

vi.mock("./window/sideChatWindows", () => ({
  getSideChatWindows: () => [],
}));

import { createDesktopBackendHost } from "./desktopAppBackendHost";
import { desktopApp } from "./desktopAppState";

const PAYLOAD: RemoteThreadCommand = {
  kind: "prepare-worktree",
  threadId: "t1",
  projectId: "p1",
  worktreePath: "C:/repo/wt",
};

function createHost(
  getFrontendPreference = (): { enabled: boolean } | undefined => undefined,
): ReturnType<typeof createDesktopBackendHost> {
  return createDesktopBackendHost({
    getFrontendPreference,
    backendHostPath: "C:/poracode-backend-host-test/backendHost.cjs",
    initialize: vi.fn<() => void>() as never,
    getAutoUpdater: vi.fn<() => void>() as never,
    browser: {} as never,
  });
}

function dispatchThreadCommand(): unknown {
  const handler = hoisted.clientOptions?.handleNativeRequest as (
    request: BackendNativeRequest,
  ) => unknown;
  return handler({ operation: "dispatch-thread-command", payload: PAYLOAD });
}

it("opens URLs from live port rows and forwards the exact identity for close", async () => {
  createHost();
  const nativeRequest = hoisted.clientOptions?.handleNativeRequest as (
    request: BackendNativeRequest,
  ) => unknown;
  const identity = { port: 4173, address: "*", pid: 401, processStartedAt: "start-token" };
  const url = "http://127.0.0.1:4173";
  hoisted.listLocalPorts.mockResolvedValue({
    ports: [{ ...identity, url, canClose: true, processName: "node" }],
  });
  hoisted.closeLocalPort.mockResolvedValue({ closed: false });
  const ports = (
    command: Extract<BackendNativeRequest, { operation: "local-ports" }>["payload"]["command"],
  ) => nativeRequest({ operation: "local-ports", payload: { version: 1, command } });
  await expect(
    ports({ action: "open", port: 4173, address: "127.0.0.1", target: "system" }),
  ).resolves.toEqual({
    action: "open",
    opened: false,
  });
  expect(hoisted.openExternal).not.toHaveBeenCalled();
  await expect(
    ports({ action: "open", port: 4173, address: "*", target: "system" }),
  ).resolves.toEqual({
    action: "open",
    opened: true,
    url,
    target: "system",
  });
  expect(hoisted.openExternal).toHaveBeenCalledExactlyOnceWith(url);
  const createTab = vi.fn<NonNullable<typeof desktopApp.browserPanelManager>["createTab"]>();
  const previousPanel = desktopApp.browserPanelManager;
  desktopApp.browserPanelManager = { createTab } as unknown as NonNullable<typeof previousPanel>;
  try {
    await expect(
      ports({ action: "open", port: 4173, address: "*", target: "app" }),
    ).resolves.toEqual({
      action: "open",
      opened: true,
      url,
      target: "app",
    });
    expect(createTab).toHaveBeenCalledExactlyOnceWith({ url, activate: true, reveal: true });
  } finally {
    desktopApp.browserPanelManager = previousPanel;
  }
  await expect(ports({ action: "close", ...identity })).resolves.toEqual({
    action: "close",
    closed: false,
  });
  expect(hoisted.closeLocalPort).toHaveBeenCalledExactlyOnceWith(identity);
});

describe("tray feed", () => {
  beforeEach(() => {
    hoisted.callDatabase.mockReset().mockResolvedValue({ projects: [], threads: [] });
    hoisted.refreshMenu.mockClear();
  });

  it("debounces refreshes onto one coalesced snapshot read", async () => {
    vi.useFakeTimers();
    try {
      const snapshot = {
        projects: [{ id: "p1", name: "Project" }],
        threads: [
          {
            id: "t1",
            projectId: "p1",
            title: "Thread",
            status: "idle" as const,
            updatedAt: "2026-01-01T00:00:00.000Z",
            archived: false,
            done: false,
            worktreeBranch: "poracode/t1",
          },
        ],
      };
      hoisted.callDatabase.mockResolvedValue(snapshot);
      desktopApp.tray = { refreshMenu: hoisted.refreshMenu } as never;
      const host = createHost();
      await host.trayFeed.refresh();
      expect(hoisted.callDatabase).toHaveBeenCalledExactlyOnceWith("dbGetTraySnapshot", {});
      expect(host.trayFeed.getProjects()).toEqual(snapshot.projects);
      expect(host.trayFeed.getThreads()).toEqual(snapshot.threads);

      const first = host.trayFeed.refresh();
      const second = host.trayFeed.refresh();
      expect(hoisted.callDatabase).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(150);
      await Promise.all([first, second]);
      expect(hoisted.callDatabase).toHaveBeenCalledTimes(2);
      expect(hoisted.refreshMenu).toHaveBeenCalledTimes(2);
    } finally {
      desktopApp.tray = null;
      vi.useRealTimers();
    }
  });
});

describe("dispatch-thread-command", () => {
  beforeEach(() => {
    hoisted.clientOptions = null;
    hoisted.ensureReadyMainWindowForDesktopAction.mockClear();
    hoisted.openThreadFromTray.mockClear();
    hoisted.syncRendererWindowPresence.mockClear();
    desktopApp.mainWindow = null;
    desktopApp.quickComposerLifecycle = null;
    desktopApp.pendingThreadCommands.length = 0;
    desktopApp.isQuitting = false;
  });

  it("returns false without waking or queueing when no main window exists", () => {
    createHost();

    expect(dispatchThreadCommand()).toBe(false);
    expect(desktopApp.pendingThreadCommands).toEqual([]);
    expect(hoisted.ensureReadyMainWindowForDesktopAction).not.toHaveBeenCalled();
  });

  it("queues commands while the main window exists but is still booting", () => {
    const send = vi.fn<() => void>();
    desktopApp.mainWindow = {
      isDestroyed: () => false,
      webContents: { send },
    } as never;
    desktopApp.quickComposerLifecycle = { isMainReady: () => false } as never;
    createHost();

    expect(dispatchThreadCommand()).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(desktopApp.pendingThreadCommands).toEqual([PAYLOAD]);
  });

  it("sends directly to a live ready window when the queue is empty", () => {
    const send = vi.fn<() => void>();
    desktopApp.mainWindow = {
      isDestroyed: () => false,
      webContents: { send },
    } as never;
    createHost();

    expect(dispatchThreadCommand()).toBe(true);
    expect(send).toHaveBeenCalledWith(IPC_EVENT_CHANNELS.remoteThreadCommand, PAYLOAD);
    expect(desktopApp.pendingThreadCommands).toEqual([]);
  });
});

describe("zero-window fallback behavior", () => {
  beforeEach(() => {
    hoisted.clientOptions = null;
    hoisted.showUserNotificationFallback.mockClear();
    hoisted.readSharedSettingsFile.mockReset().mockReturnValue({ notificationSound: true });
    hoisted.ensureReadyMainWindowForDesktopAction.mockReset().mockResolvedValue(null);
    hoisted.requestDesktopMemorySync.mockClear();
    hoisted.requestDesktopProviderLogin.mockClear();
    hoisted.syncRendererWindowPresence.mockClear();
    desktopApp.mainWindow = null;
    desktopApp.poracodePaths = { settingsPath: "/tmp/settings.json" } as never;
  });

  it("honors notificationSound setting in zero-window user-notification fallback", () => {
    createHost();
    const onNativeEvent = hoisted.clientOptions?.onNativeEvent as (
      event: BackendNativeEvent,
    ) => void;
    const notification = {
      threadId: "t1",
      category: "done" as const,
      projectName: "Proj",
      threadTitle: "Title",
      status: "finished" as const,
    };

    hoisted.readSharedSettingsFile.mockReturnValueOnce({ notificationSound: true });
    onNativeEvent({ type: "user-notification", notification });
    expect(hoisted.showUserNotificationFallback).toHaveBeenLastCalledWith(
      notification,
      expect.any(Function),
      hoisted.openThreadFromTray,
      { silent: false },
    );

    hoisted.readSharedSettingsFile.mockReturnValueOnce({ notificationSound: false });
    onNativeEvent({ type: "user-notification", notification });
    expect(hoisted.showUserNotificationFallback).toHaveBeenLastCalledWith(
      notification,
      expect.any(Function),
      hoisted.openThreadFromTray,
      { silent: true },
    );
  });

  it("wakes the main window lazily (hidden vs visible) for desktop-brokered actions", async () => {
    const fakeWindow = { isDestroyed: () => false };
    hoisted.ensureReadyMainWindowForDesktopAction.mockResolvedValue(fakeWindow);
    createHost();
    const nativeRequest = hoisted.clientOptions?.handleNativeRequest as (
      request: BackendNativeRequest,
    ) => Promise<unknown>;

    await nativeRequest({ operation: "memory-sync", payload: { version: 1 } as never });
    expect(hoisted.ensureReadyMainWindowForDesktopAction).toHaveBeenCalledWith({ show: false });
    expect(hoisted.requestDesktopMemorySync).toHaveBeenCalledWith(fakeWindow, { version: 1 });

    const readRequest = { version: 1, threadId: foreignThreadReference() } as const;
    await nativeRequest({ operation: "cross-host-thread-read", payload: readRequest });
    expect(hoisted.ensureReadyMainWindowForDesktopAction).toHaveBeenCalledWith({ show: false });
    expect(hoisted.requestDesktopCrossHostThreadRead).toHaveBeenCalledWith(fakeWindow, readRequest);

    await nativeRequest({
      operation: "provider-login",
      payload: { version: 1, provider: "claude" } as never,
    });
    expect(hoisted.ensureReadyMainWindowForDesktopAction).toHaveBeenCalledWith({ show: true });
    expect(hoisted.requestDesktopProviderLogin).toHaveBeenCalledWith(fakeWindow, {
      version: 1,
      provider: "claude",
    });
  });

  it("re-syncs renderer window presence after backend host reset", () => {
    createHost();
    const onReset = hoisted.clientOptions?.onReset as () => void;
    onReset();
    expect(hoisted.syncRendererWindowPresence).toHaveBeenCalledOnce();
  });

  it("forwards computer-use-activity native events to the desktop overlay", () => {
    const setActivity = vi.fn<() => void>();
    const previousOverlay = desktopApp.computerUseDesktopOverlay;
    desktopApp.computerUseDesktopOverlay = { setActivity } as never;
    try {
      createHost();
      const onNativeEvent = hoisted.clientOptions?.onNativeEvent as (
        event: BackendNativeEvent,
      ) => void;
      const event = { kind: "session", threadId: "cu-1", active: true } as const;
      onNativeEvent({ type: "computer-use-activity", event });
      expect(setActivity).toHaveBeenCalledExactlyOnceWith(event);
    } finally {
      desktopApp.computerUseDesktopOverlay = previousOverlay;
    }
  });
});

function foreignThreadReference(): string {
  return encodePortableCrossHostThreadReference({
    sourceHostId: "mac",
    sourceThreadId: "source",
    grantId: "5704a46b-a965-44fe-983e-e00a0d2288b0",
  });
}

it("projects the current frontend choice onto unrelated host setting updates", () => {
  const send = vi.fn<(...args: unknown[]) => void>();
  const previous = desktopApp.mainWindow;
  desktopApp.mainWindow = { isDestroyed: () => false, webContents: { send } } as never;
  try {
    const preference = { enabled: true };
    createHost(() => preference);
    const emit = hoisted.clientOptions!.onNativeEvent as (event: BackendNativeEvent) => void;
    const settings = { ...defaultSharedSettings, bloodFrontend: false };
    for (const enabled of [true, false]) {
      preference.enabled = enabled;
      emit({ type: "shared-settings-changed", settings, pluginInventoryChanged: true });
      expect(send).toHaveBeenLastCalledWith(
        IPC_EVENT_CHANNELS.sharedSettingsChanged,
        { ...settings, bloodFrontend: enabled },
        true,
      );
      expect(settings.bloodFrontend).toBe(false);
    }
  } finally {
    desktopApp.mainWindow = previous;
  }
});
